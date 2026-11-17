// The server service (Q63-Q67): the probed profile (cached 30 s), its problems, logs, and the
// change engine. Every action goes through the injected Runner, so tests use a fake.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { redact } from "../redact.js";
import { ChangeRefused, createChangeEngine, type StoredRun } from "./changes.js";
import { serverLogs } from "./logs.js";
import { newServerFacts, type NewServerFacts } from "./adopt.js";
import { NATIVE_BACKUP_DIR } from "./ops-handlers.js";
import { listPodmanBackups } from "./podman-changes.js";
import { NATIVE_LIST_BACKUPS_SCRIPT } from "./scripts/ops.js";
import { probeServer } from "./probe.js";
import { lastJson, validTarget, type Runner } from "./ssh.js";
import { serverProblems, unreachableProblem } from "./status.js";
import type { ChangeHandler, ChangePlan, ServerBackups, ServerLogs, ServerView, ServiceState, UseNewResult } from "./types.js";
export type { ServerView } from "./types.js";

export const SERVER_CACHE_MS = 30_000;

export interface ServerServiceOptions {
  runner: Runner;
  settings: { serverSsh(): Promise<string> };
  handlers: readonly ChangeHandler<any>[];
  /** The Honcho workspace, for the API's queue status when the server serves it without a key. */
  workspace?(): Promise<string | null>;
  /** Values to redact from logs (config keys, bb-secrets values). */
  denyValues?(): Promise<string[]>;
  /** User patterns to redact (Memory › Settings › Privacy). */
  patterns?(): Promise<RegExp[]>;
  /** A bb secret the user entered through bb's secrets prompt; handlers read it, nothing logs it. */
  secret?(name: string): Promise<string | null>;
  /** Where a change hands a secret it produced (rotate-keys' new keys). */
  secretOutput?(name: string, value: string): void;
  /** Switches bb to a server it just set up (lib/server/adopt.ts). */
  adopt?(facts: NewServerFacts): Promise<UseNewResult>;
  cacheMs?: number;
  now?(): number;
}

type Bb = Pick<BbPluginApi, "storage" | "realtime">;

export function createServerService(bb: Bb, options: ServerServiceOptions) {
  const now = options.now ?? Date.now;
  const cacheMs = options.cacheMs ?? SERVER_CACHE_MS;
  let cache: { target: string; at: number; view: ServerView } | null = null;
  const inflight = new Map<string, Promise<ServerView>>();
  let deny: string[] = [];
  let patterns: RegExp[] = [];

  const refreshRedaction = async () => {
    deny = await options.denyValues?.().catch(() => deny) ?? deny;
    patterns = await options.patterns?.().catch(() => patterns) ?? patterns;
  };
  const clean = (text: string) => redact(text, { deny, patterns });
  const publish = () => { try { bb.realtime.publish("changed", { what: "server" }); } catch { /* best effort */ } };

  async function target(): Promise<string> {
    const value = await options.settings.serverSsh().catch(() => "");
    return typeof value === "string" ? value.trim() : "";
  }

  async function probe(t: string): Promise<ServerView> {
    let pending = inflight.get(t);
    if (!pending) {
      pending = (async (): Promise<ServerView> => {
        try {
          const workspace = await options.workspace?.().catch(() => null) ?? undefined;
          const profile = await probeServer(options.runner, t, { workspace: workspace ?? undefined });
          return { target: t, profile, problems: serverProblems(profile), error: null, running: engine.running(t) };
        } catch (error) {
          const message = clean(error instanceof Error ? error.message : "The probe failed.").text;
          return { target: t, profile: null, problems: [unreachableProblem(t, message)], error: message, running: engine.running(t) };
        }
      })().finally(() => inflight.delete(t));
      inflight.set(t, pending);
    }
    const view = await pending;
    cache = { target: t, at: now(), view };
    return view;
  }

  async function get(force = false): Promise<ServerView> {
    const t = await target();
    if (!t) return { target: "", profile: null, problems: [], error: null, running: null };
    if (!validTarget(t)) return { target: t, profile: null, problems: [unreachableProblem(t, "That server login isn't valid: use user@host, a host name, or local.")], error: "That server login isn't valid.", running: null };
    if (!force && cache && cache.target === t && now() - cache.at < cacheMs) return { ...cache.view, running: engine.running(t) };
    return probe(t);
  }

  const engine = createChangeEngine({
    kv: bb.storage.kv,
    runner: options.runner,
    handlers: options.handlers,
    async current() {
      const view = await get();
      if (!view.target) throw new ChangeRefused("Set the server login in Settings › Server first.");
      if (!view.profile) throw new ChangeRefused(view.error ?? "Can't reach the server.");
      return { target: view.target, profile: view.profile };
    },
    publish,
    redact: text => clean(text).text,
    secret: options.secret,
    secretOutput: options.secretOutput,
    finished: () => { cache = null; },
    now: options.now,
  });

  return {
    get: () => get(false),
    probe: async () => { const view = await get(true); publish(); return view; },
    async logs(role: ServiceState["role"], lines: number): Promise<ServerLogs> {
      const view = await get();
      if (!view.profile) throw new ChangeRefused(view.error ?? "Set the server login in Settings › Server first.");
      await refreshRedaction();
      return serverLogs(options.runner, view.profile, role, lines, clean);
    },
    /**
     * Builds a plan. `target` names another server for setting up a new one (bootstrap only): it is
     * probed read-only first, and the plan is pinned to it.
     */
    async plan(kind: ChangePlan["kind"], input: unknown, target?: string) {
      const named = target?.trim();
      if (!named) return engine.plan(kind, input);
      if (kind !== "bootstrap") throw new ChangeRefused("Only setting up a new server can name another machine.");
      if (!validTarget(named)) throw new ChangeRefused("That login isn't valid: use user@host, a host name, or local.");
      const view = await probe(named);
      if (!view.profile) throw new ChangeRefused(view.error ?? `Can't reach ${named}.`);
      return engine.plan(kind, input, { target: named, profile: view.profile });
    },
    /** The server's saved database dumps, newest first. Read-only. */
    async backups(): Promise<ServerBackups> {
      const view = await get();
      const p = view.profile;
      if (!p) throw new ChangeRefused(view.error ?? "Set the server login in Settings › Server first.");
      if (p.layout === "podman") {
        const user = p.podman?.user ?? "honcho";
        return { layout: p.layout, dir: `~${user}/.local/share/honcho/backups`, backups: await listPodmanBackups(options.runner, view.target, {}, p), canRestore: true };
      }
      if (p.layout === "native-systemd") {
        const out = lastJson<{ ok: boolean; backups?: Array<{ name: string; bytes: number; at: number }> }>(await options.runner(view.target, NATIVE_LIST_BACKUPS_SCRIPT, { args: [NATIVE_BACKUP_DIR], timeoutMs: 30_000 }));
        const backups = (out.backups ?? []).map(b => ({ name: b.name, bytes: b.bytes, at: new Date(b.at * 1000).toISOString() }));
        return { layout: p.layout, dir: NATIVE_BACKUP_DIR, backups, canRestore: false };
      }
      return { layout: p.layout, dir: null, backups: [], canRestore: false };
    },
    /** After a set-up finished: point bb at the new server and install its key (never through the page). */
    async useNew(planId: string): Promise<UseNewResult> {
      if (!options.adopt) throw new ChangeRefused("bb can't switch to a new server here.");
      const row = (await engine.history()).find(r => r.plan.id === planId);
      if (!row || row.plan.kind !== "bootstrap") throw new ChangeRefused("There's no new server with that id.");
      if (row.run.status !== "done") throw new ChangeRefused("That set-up didn't finish, so there's no server to switch to.");
      const facts = newServerFacts(row.plan.facts);
      if (!facts) throw new ChangeRefused("bb doesn't know where that server listens.");
      let result: UseNewResult;
      try { result = await options.adopt(facts); }
      catch (error) { throw new ChangeRefused(error instanceof Error ? error.message : "bb couldn't switch to the new server."); }
      cache = null;
      publish();
      return result;
    },
    async confirm(planId: string, typed?: string) { await refreshRedaction(); return engine.confirm(planId, typed); },
    run: (planId: string) => engine.run(planId),
    cancel: async (planId: string) => { const result = await engine.cancel(planId); publish(); return result; },
    history: (): Promise<StoredRun[]> => engine.history(),
    /** Tests: resolves once every started change has ended. */
    idle: () => engine.idle(),
    stop: () => engine.stop(),
  };
}
export type ServerService = ReturnType<typeof createServerService>;
