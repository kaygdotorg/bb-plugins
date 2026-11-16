// The change engine (Q67): every server change is a plan first, then a confirm, then a run with a
// live step log. It stores plans (10 min expiry), checks the typed confirmation, runs one change at a
// time per server, logs each step through redaction, rolls back by itself when a step fails, and
// keeps the last runs in bb.storage.kv. The handlers (one per kind, from each slice) do the work.
//
// Several handlers may share a kind (native and podman backups): the first whose plan() accepts the
// server's profile wins, so each handler throws a plain-words Error for layouts it doesn't serve.
import { randomUUID } from "node:crypto";
import type { Runner } from "./ssh.js";
import type { ChangeContext, ChangeHandler, ChangePlan, ChangeRun, ServerProfile, StepLog } from "./types.js";

export const PLAN_TTL_MS = 10 * 60_000;
export const RUNS_KEY = "server.runs";
export const KEEP_RUNS = 10;
/** Per step, in memory. The stored copy keeps a shorter tail (kv rows are capped at 256 KB). */
const STEP_OUTPUT_MAX = 64 * 1024;
const STORED_OUTPUT_MAX = 8 * 1024;
const PUBLISH_EVERY_MS = 500;

/** A refusal in plain words (the RPC layer turns it into an invalid-input refusal). */
export class ChangeRefused extends Error {
  constructor(message: string) { super(message); this.name = "ChangeRefused"; }
}

interface Kv { get<T>(key: string): Promise<T | undefined>; set(key: string, value: unknown): Promise<void> }
export interface StoredRun { plan: ChangePlan; run: ChangeRun }

export interface ChangeEngineOptions {
  kv: Kv;
  runner: Runner;
  handlers: readonly ChangeHandler<any>[];
  /** The server and its profile now (the service's cached probe). Throws when there is none. */
  current(): Promise<{ target: string; profile: ServerProfile }>;
  /** realtime "changed" {what:"server"}. */
  publish(): void;
  /** Run text through the plugin's redaction before it reaches a log. */
  redact(text: string): string;
  secret?(name: string): Promise<string | null>;
  /** Called after each run ends (the service drops its cached profile). */
  finished?(target: string): void;
  now?(): number;
  ttlMs?: number;
}

interface Entry {
  plan: ChangePlan;
  input: unknown;
  handler: ChangeHandler<any>;
  target: string;
  profile: ServerProfile;
  run: ChangeRun | null;
  controller: AbortController | null;
  done: Promise<void> | null;
  /** Secrets a step handed back (ctx.secretOutput): memory only, never logged or persisted, taken once. */
  secrets?: Map<string, string>;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)) || "The step failed.";
const tail = (text: string, max: number) => (text.length > max ? `…${text.slice(text.length - max)}` : text);

export function createChangeEngine(options: ChangeEngineOptions) {
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? PLAN_TTL_MS;
  const plans = new Map<string, Entry>();
  let publishTimer: ReturnType<typeof setTimeout> | null = null;
  let persistChain: Promise<void> = Promise.resolve();

  const publishSoon = () => {
    if (publishTimer) return;
    publishTimer = setTimeout(() => { publishTimer = null; options.publish(); }, PUBLISH_EVERY_MS);
  };
  const publishNow = () => {
    if (publishTimer) { clearTimeout(publishTimer); publishTimer = null; }
    options.publish();
  };

  function prune() {
    const t = now();
    for (const [id, e] of plans) {
      // Unstarted plans expire; finished runs stay readable from the store.
      if (!e.run && Date.parse(e.plan.expiresAt) <= t) plans.delete(id);
      else if (e.run && e.run.status !== "running" && Date.parse(e.run.endedAt ?? e.run.startedAt) + ttl <= t) plans.delete(id);
    }
  }

  async function stored(): Promise<StoredRun[]> {
    const rows = await options.kv.get<StoredRun[]>(RUNS_KEY).catch(() => undefined);
    if (!Array.isArray(rows)) return [];
    // A run marked running that this generation doesn't hold was cut off by a bb restart.
    return rows.map(r => r.run.status === "running" && !plans.get(r.plan.id)?.run
      ? { plan: r.plan, run: { ...r.run, status: "failed" as const, endedAt: r.run.endedAt ?? r.run.startedAt, error: "bb restarted while this change ran. Check the server before trying again." } }
      : r);
  }

  function persist(entry: Entry): Promise<void> {
    const snapshot: StoredRun = {
      plan: entry.plan,
      run: { ...entry.run!, steps: entry.run!.steps.map(s => ({ ...s, output: tail(s.output, STORED_OUTPUT_MAX) })) },
    };
    persistChain = persistChain.then(async () => {
      const rows = (await stored()).filter(r => r.plan.id !== snapshot.plan.id);
      await options.kv.set(RUNS_KEY, [snapshot, ...rows].slice(0, KEEP_RUNS));
    }).catch(() => undefined);
    return persistChain;
  }

  function context(entry: Entry, step: StepLog, signal: AbortSignal): ChangeContext {
    return {
      runner: options.runner,
      target: entry.target,
      profile: entry.profile,
      signal,
      log(text: string) {
        const clean = options.redact(String(text));
        step.output = tail(step.output ? `${step.output}${step.output.endsWith("\n") ? "" : "\n"}${clean}` : clean, STEP_OUTPUT_MAX);
        publishSoon();
      },
      secret: (name: string) => options.secret?.(name) ?? Promise.resolve(null),
      secretOutput(name: string, value: string) { (entry.secrets ??= new Map()).set(name, value); },
    };
  }

  async function execute(entry: Entry): Promise<void> {
    const run = entry.run!;
    const signal = entry.controller!.signal;
    const completed: string[] = [];
    let failure: string | null = null;
    for (const step of entry.plan.steps) {
      const log = run.steps.find(s => s.stepId === step.id)!;
      if (signal.aborted) { failure = "Stopped before this step."; break; }
      log.status = "running";
      publishNow();
      try {
        await entry.handler.run(step.id, entry.input, context(entry, log, signal));
        if (signal.aborted) throw new Error("Stopped.");
        log.status = "done";
        completed.unshift(step.id);
      } catch (error) {
        log.status = "failed";
        failure = signal.aborted ? "Stopped." : message(error);
        context(entry, log, signal).log(failure);
        break;
      }
    }
    for (const s of run.steps) if (s.status === "pending") s.status = "skipped";
    if (failure === null) run.status = "done";
    else {
      run.error = failure;
      if (entry.handler.rollback) {
        const log: StepLog = { stepId: "rollback", status: "running", output: "" };
        run.steps.push(log);
        publishNow();
        // A stop request never stops the rollback itself.
        const rollbackSignal = new AbortController().signal;
        try {
          await entry.handler.rollback(entry.input, context(entry, log, rollbackSignal), completed);
          log.status = "done";
          run.status = "rolled-back";
        } catch (error) {
          log.status = "failed";
          context(entry, log, rollbackSignal).log(`The rollback failed too: ${message(error)}`);
          run.status = "failed";
        }
      } else run.status = "failed";
    }
    run.endedAt = new Date(now()).toISOString();
    entry.controller = null;
    await persist(entry);
    try { options.finished?.(entry.target); } catch { /* best effort */ }
    publishNow();
  }

  function find(planId: string): Entry {
    prune();
    const entry = plans.get(planId);
    if (!entry) throw new ChangeRefused("That plan has expired or doesn't exist. Make a new one.");
    return entry;
  }

  return {
    /** Builds and stores a plan. The handler's parse and plan errors come back as refusals. */
    async plan(kind: ChangePlan["kind"], input: unknown): Promise<ChangePlan> {
      prune();
      const candidates = options.handlers.filter(h => h.kind === kind);
      if (!candidates.length) throw new ChangeRefused("The plugin can't make that change yet.");
      const { target, profile } = await options.current();
      let first: string | null = null;
      for (const handler of candidates) {
        let parsed: unknown;
        try { parsed = handler.parse(input); }
        catch { first ??= "That change's details aren't valid."; continue; }
        let base: Omit<ChangePlan, "id" | "createdAt" | "expiresAt">;
        try { base = handler.plan(parsed, profile); }
        catch (error) { first ??= message(error); continue; }
        const t = now();
        const plan: ChangePlan = { ...base, kind, id: randomUUID(), createdAt: new Date(t).toISOString(), expiresAt: new Date(t + ttl).toISOString() };
        plans.set(plan.id, { plan, input: parsed, handler, target, profile, run: null, controller: null, done: null });
        return plan;
      }
      throw new ChangeRefused(first ?? "That change doesn't apply to this server.");
    },

    /** Checks the typed confirmation and starts the run. Returns the run as it starts. */
    async confirm(planId: string, typed?: string): Promise<ChangeRun> {
      const entry = find(planId);
      if (entry.run) return entry.run;
      if (Date.parse(entry.plan.expiresAt) <= now()) { plans.delete(planId); throw new ChangeRefused("That plan has expired. Make a new one."); }
      if (entry.plan.confirmText !== null && (typed ?? "").trim() !== entry.plan.confirmText) {
        throw new ChangeRefused(`Type ${entry.plan.confirmText} exactly to go ahead.`);
      }
      const { target } = await options.current().catch(() => ({ target: entry.target }));
      if (target !== entry.target) throw new ChangeRefused("The server login changed since this plan was made. Make a new one.");
      for (const other of plans.values()) {
        if (other !== entry && other.target === entry.target && other.run?.status === "running") {
          throw new ChangeRefused(`Another change is running on this server (${other.plan.title}). Wait for it to finish.`);
        }
      }
      entry.run = {
        planId, kind: entry.plan.kind, title: entry.plan.title, status: "running", error: null,
        steps: entry.plan.steps.map(s => ({ stepId: s.id, status: "pending", output: "" })),
        startedAt: new Date(now()).toISOString(), endedAt: null,
      };
      entry.controller = new AbortController();
      await persist(entry);
      entry.done = execute(entry).catch(() => undefined);
      publishNow();
      return entry.run;
    },

    /** The run's live state (poll while it runs). Finished runs are read back from the store. */
    async run(planId: string): Promise<ChangeRun> {
      prune();
      const entry = plans.get(planId);
      if (entry?.run) return entry.run;
      if (entry) throw new ChangeRefused("That plan hasn't been confirmed yet.");
      const row = (await stored()).find(r => r.plan.id === planId);
      if (!row) throw new ChangeRefused("There's no change with that id.");
      return row.run;
    },

    /** Drops an unconfirmed plan, or stops a running change (its rollback still runs). */
    async cancel(planId: string): Promise<{ ok: true; run: ChangeRun | null }> {
      prune();
      const entry = plans.get(planId);
      if (!entry) return { ok: true, run: null };
      if (!entry.run) { plans.delete(planId); return { ok: true, run: null }; }
      entry.controller?.abort();
      return { ok: true, run: entry.run };
    },

    /** The last runs, newest first. */
    async history(): Promise<StoredRun[]> {
      const rows = await stored();
      return rows.map(r => { const live = plans.get(r.plan.id)?.run; return live ? { plan: r.plan, run: live } : r; });
    },

    /**
     * Hands over, once, the secrets a run's steps produced (e.g. the admin key
     * bootstrap mints), for the caller that confirmed the plan. They live only
     * in memory and are gone after this call or when the plan is pruned.
     */
    takeSecrets(planId: string): Record<string, string> {
      const entry = plans.get(planId);
      if (!entry?.secrets?.size) return {};
      const out = Object.fromEntries(entry.secrets);
      entry.secrets.clear();
      return out;
    },

    /** The change running on a server now, if any. */
    running(target: string): ChangeRun | null {
      for (const e of plans.values()) if (e.target === target && e.run?.status === "running") return e.run;
      return null;
    },

    /** Resolves when every started run has ended (tests and dispose). */
    async idle(): Promise<void> { await Promise.all([...plans.values()].map(e => e.done)); await persistChain; },

    stop() { if (publishTimer) { clearTimeout(publishTimer); publishTimer = null; } },
  };
}
export type ChangeEngine = ReturnType<typeof createChangeEngine>;
