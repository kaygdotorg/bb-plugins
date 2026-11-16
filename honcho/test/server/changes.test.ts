import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createChangeEngine, KEEP_RUNS, PLAN_TTL_MS, RUNS_KEY, type StoredRun } from "../../lib/server/changes";
import type { ChangeHandler } from "../../lib/server/types";
import { fakeBb, fakeRunner, nativeProfile } from "./fakes";

type Input = { fail?: string; slow?: boolean };
function handler(events: string[], options: { kind?: ChangeHandler["kind"]; confirmText?: string | null; rollback?: "ok" | "throws" | "none"; refuse?: string } = {}): ChangeHandler<Input> {
  const h: ChangeHandler<Input> = {
    kind: options.kind ?? "restart",
    parse: input => z.object({ fail: z.string().optional(), slow: z.boolean().optional() }).strict().parse(input ?? {}),
    plan(_input, profile) {
      if (options.refuse) throw new Error(options.refuse);
      return { kind: options.kind ?? "restart", title: `Do it on ${profile.hostname}`, steps: [{ id: "a", title: "A" }, { id: "b", title: "B" }, { id: "c", title: "C" }], backup: null, rollback: "Undo", confirmText: options.confirmText ?? null };
    },
    async run(stepId, input, ctx) {
      events.push(`run:${stepId}`);
      ctx.log(`step ${stepId} with synthetic-secret-1`);
      if (input.slow && stepId === "b") await new Promise<void>((resolve, reject) => {
        ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        setTimeout(resolve, 5_000);
      });
      if (input.fail === stepId) throw new Error(`step ${stepId} broke`);
    },
  };
  if (options.rollback !== "none") h.rollback = async (_input, ctx, completed) => {
    events.push(`rollback:${completed.join(",")}`);
    ctx.log("undoing");
    if (options.rollback === "throws") throw new Error("could not undo");
  };
  return h;
}

let clock = Date.parse("2026-11-16T10:00:00Z");
function engine(handlers: ChangeHandler<any>[], target = "root@srv1") {
  const { bb, store, published } = fakeBb();
  const { runner } = fakeRunner();
  const state = { target };
  const e = createChangeEngine({
    kv: (bb as any).storage.kv, runner, handlers,
    current: async () => ({ target: state.target, profile: nativeProfile({ target: state.target }) }),
    publish: () => published.push(["changed", { what: "server" }]),
    redact: text => text.replaceAll("synthetic-secret-1", "[REDACTED]"),
    now: () => clock,
  });
  return { e, store, published, state };
}
afterEach(() => { clock = Date.parse("2026-11-16T10:00:00Z"); });

describe("change engine", () => {
  it("plans, then runs every step in order with a redacted live log", async () => {
    const events: string[] = [];
    const { e, store, published } = engine([handler(events)]);
    const plan = await e.plan("restart", {});
    expect(plan).toMatchObject({ kind: "restart", title: "Do it on srv1", confirmText: null, createdAt: "2026-11-16T10:00:00.000Z", expiresAt: new Date(clock + PLAN_TTL_MS).toISOString() });
    expect(events).toEqual([]); // a plan runs nothing
    const started = await e.confirm(plan.id);
    expect(started.status).toBe("running");
    await e.idle();
    const run = await e.run(plan.id);
    expect(events).toEqual(["run:a", "run:b", "run:c"]);
    expect(run).toMatchObject({ status: "done", kind: "restart", error: null, endedAt: "2026-11-16T10:00:00.000Z" });
    expect(run.steps.map(s => [s.stepId, s.status, s.output])).toEqual([["a", "done", "step a with [REDACTED]"], ["b", "done", "step b with [REDACTED]"], ["c", "done", "step c with [REDACTED]"]]);
    expect(published.length).toBeGreaterThan(0);
    expect((store.get(RUNS_KEY) as StoredRun[])[0]!.run.status).toBe("done");
    // Confirming again returns the same run instead of running twice.
    expect((await e.confirm(plan.id)).status).toBe("done");
    expect(events).toHaveLength(3);
  });

  it("rolls back by itself when a step fails, passing the done steps newest first", async () => {
    const events: string[] = [];
    const { e } = engine([handler(events)]);
    const plan = await e.plan("restart", { fail: "c" });
    await e.confirm(plan.id);
    await e.idle();
    const run = await e.run(plan.id);
    expect(events).toEqual(["run:a", "run:b", "run:c", "rollback:b,a"]);
    expect(run.status).toBe("rolled-back");
    expect(run.error).toBe("step c broke");
    expect(run.steps.map(s => [s.stepId, s.status])).toEqual([["a", "done"], ["b", "done"], ["c", "failed"], ["rollback", "done"]]);
    expect(run.steps[2]!.output).toContain("step c broke");
  });

  it("marks the run failed when there's no rollback or the rollback fails, and skips the rest", async () => {
    for (const rollback of ["none", "throws"] as const) {
      const events: string[] = [];
      const { e } = engine([handler(events, { rollback })]);
      const plan = await e.plan("restart", { fail: "a" });
      await e.confirm(plan.id); await e.idle();
      const run = await e.run(plan.id);
      expect(run.status).toBe("failed");
      expect(run.steps.find(s => s.stepId === "b")!.status).toBe("skipped");
      if (rollback === "throws") expect(run.steps.at(-1)!.output).toContain("The rollback failed too: could not undo");
    }
  });

  it("requires the typed confirmation exactly", async () => {
    const events: string[] = [];
    const { e } = engine([handler(events, { confirmText: "srv1" })]);
    const plan = await e.plan("restart", {});
    await expect(e.confirm(plan.id)).rejects.toThrow("Type srv1 exactly to go ahead.");
    await expect(e.confirm(plan.id, "srv")).rejects.toThrow(/exactly/);
    expect(events).toEqual([]);
    await e.confirm(plan.id, " srv1 ");
    await e.idle();
    expect(events).toHaveLength(3);
  });

  it("expires plans after 10 minutes", async () => {
    const { e } = engine([handler([])]);
    const plan = await e.plan("restart", {});
    clock += PLAN_TTL_MS + 1;
    await expect(e.confirm(plan.id)).rejects.toThrow(/expired/);
  });

  it("runs one change at a time per server, and stops a running one (its rollback still runs)", async () => {
    const events: string[] = [];
    const { e } = engine([handler(events)]);
    const first = await e.plan("restart", { slow: true });
    const second = await e.plan("restart", {});
    await e.confirm(first.id);
    await new Promise(r => setTimeout(r, 20));
    await expect(e.confirm(second.id)).rejects.toThrow(/Another change is running on this server/);
    expect(e.running("root@srv1")?.planId).toBe(first.id);
    const cancelled = await e.cancel(first.id);
    expect(cancelled.ok).toBe(true);
    await e.idle();
    const run = await e.run(first.id);
    expect(run.status).toBe("rolled-back");
    expect(run.error).toBe("Stopped.");
    expect(events).toEqual(["run:a", "run:b", "rollback:a"]);
    // Now the second may run.
    await e.confirm(second.id); await e.idle();
    expect((await e.run(second.id)).status).toBe("done");
  });

  it("drops an unconfirmed plan on cancel", async () => {
    const { e } = engine([handler([])]);
    const plan = await e.plan("restart", {});
    expect(await e.cancel(plan.id)).toEqual({ ok: true, run: null });
    await expect(e.confirm(plan.id)).rejects.toThrow(/expired or doesn't exist/);
  });

  it("refuses a confirm after the server login changed", async () => {
    const { e, state } = engine([handler([])]);
    const plan = await e.plan("restart", {});
    state.target = "root@other";
    await expect(e.confirm(plan.id)).rejects.toThrow(/server login changed/);
  });

  it("picks the first handler of a kind whose plan accepts the server, and reports the first refusal", async () => {
    const events: string[] = [];
    const { e } = engine([handler(events, { kind: "backup", refuse: "This backup is for podman servers." }), handler(events, { kind: "backup" })]);
    expect((await e.plan("backup", {})).title).toBe("Do it on srv1");
    const only = engine([handler(events, { kind: "backup", refuse: "This backup is for podman servers." })]).e;
    await expect(only.plan("backup", {})).rejects.toThrow("This backup is for podman servers.");
    await expect(only.plan("migrate", {})).rejects.toThrow("The plugin can't make that change yet.");
    await expect(e.plan("backup", { nope: 1 })).rejects.toThrow("That change's details aren't valid.");
  });

  it("keeps the last runs in kv, and marks a run cut off by a restart as failed", async () => {
    const { e, store } = engine([handler([])]);
    for (let i = 0; i < KEEP_RUNS + 2; i++) { const p = await e.plan("restart", {}); await e.confirm(p.id); await e.idle(); }
    expect((store.get(RUNS_KEY) as StoredRun[]).length).toBe(KEEP_RUNS);
    // A new generation reads the store: a row stuck at "running" was cut off.
    const rows = store.get(RUNS_KEY) as StoredRun[];
    rows[0]!.run.status = "running";
    const fresh = createChangeEngine({ kv: { get: async () => rows as never, set: async () => undefined }, runner: fakeRunner().runner, handlers: [], current: async () => { throw new Error("x"); }, publish: () => undefined, redact: t => t });
    const run = await fresh.run(rows[0]!.plan.id);
    expect(run.status).toBe("failed");
    expect(run.error).toMatch(/bb restarted/);
  });

  it("hands a step's secret output to the caller once, never into the log or the stored run", async () => {
    const h: ChangeHandler<Record<string, never>> = {
      kind: "bootstrap",
      parse: () => ({}),
      plan: () => ({ kind: "bootstrap", title: "Set up", steps: [{ id: "key", title: "Key" }], backup: "Nothing", rollback: "Remove", confirmText: null }),
      async run(_s, _i, ctx) { ctx.secretOutput!("adminKey", "synthetic-minted-value"); ctx.log("handed over"); },
    };
    const { e, store } = engine([h]);
    const plan = await e.plan("bootstrap", {});
    expect(e.takeSecrets(plan.id)).toEqual({});
    await e.confirm(plan.id);
    await e.idle();
    expect(JSON.stringify(await e.run(plan.id))).not.toContain("synthetic-minted-value");
    expect(JSON.stringify([...store.values()])).not.toContain("synthetic-minted-value");
    expect(e.takeSecrets(plan.id)).toEqual({ adminKey: "synthetic-minted-value" });
    expect(e.takeSecrets(plan.id)).toEqual({});
  });
});
