import { describe, expect, it } from "vitest";
import { LOGS_SCRIPT, RESTART_SCRIPT, HEALTH_SCRIPT } from "../../lib/server/scripts/ops";
import { PROBE_SCRIPT } from "../../lib/server/scripts/probe";
import { OPS_HANDLERS } from "../../lib/server/ops-handlers";
import { createServerService } from "../../lib/server/service";
import { registerRpc } from "../../lib/rpc-server";
import { fakeBb, fakeRunner, json, nativeProbeOutput, type Answer } from "./fakes";

function setup(answer: Answer, target = "root@srv1") {
  const { bb, published } = fakeBb();
  const { runner, calls } = fakeRunner(answer);
  const settings = { value: target };
  let clock = 1_000_000;
  const service = createServerService(bb, {
    runner, handlers: OPS_HANDLERS, settings: { serverSsh: async () => settings.value },
    workspace: async () => "hermes-test", denyValues: async () => ["synthetic-deny-1"], now: () => clock,
  });
  return { service, calls, published, settings, tick: (ms: number) => { clock += ms; } };
}
const probeOk: Answer = c => (c.script === PROBE_SCRIPT ? { stdout: nativeProbeOutput() } : json({ ok: true }));

describe("server service", () => {
  it("is quiet when no server is managed", async () => {
    const { service, calls } = setup(probeOk, "");
    expect(await service.get()).toEqual({ target: "", profile: null, problems: [], error: null, running: null });
    expect(calls).toEqual([]);
  });

  it("refuses a login that isn't valid without running anything", async () => {
    const { service, calls } = setup(probeOk, "-oProxyCommand=x");
    expect((await service.get()).error).toMatch(/isn't valid/);
    expect(calls).toEqual([]);
  });

  it("probes with the workspace and caches the profile for 30 s; probe() forces", async () => {
    const { service, calls, published, tick } = setup(probeOk);
    const first = await service.get();
    expect(first).toMatchObject({ target: "root@srv1", error: null, problems: [], running: null, profile: { layout: "native-systemd", honchoVersion: "3.6.1" } });
    expect(calls[0]!.args).toEqual(["hermes-test"]);
    await service.get(); tick(29_000); await service.get();
    expect(calls).toHaveLength(1);
    tick(2_000); await service.get();
    expect(calls).toHaveLength(2);
    await service.probe();
    expect(calls).toHaveLength(3);
    expect(published).toContainEqual(["changed", { what: "server" }]);
  });

  it("coalesces probes in flight", async () => {
    const { service, calls } = setup(probeOk);
    await Promise.all([service.get(), service.get(), service.get()]);
    expect(calls).toHaveLength(1);
  });

  it("turns an unreachable server into one problem", async () => {
    const { service } = setup({ code: 255, stderr: "ssh: connect to host srv1 port 22: Connection refused" });
    const view = await service.get();
    expect(view.profile).toBeNull();
    expect(view.problems).toEqual([{ kind: "unreachable", tone: "critical", text: "Can't reach your server (root@srv1). Can't log in to root@srv1 over SSH. Nothing answers on its SSH port.", fix: { label: "Check the server login", action: "settings" } }]);
  });

  it("reads one service's logs, capped at 500 lines and redacted", async () => {
    const { service, calls } = setup(c => (c.script === LOGS_SCRIPT ? { stdout: "line one synthetic-deny-1\nAuthorization: Bearer synthetic-bearer-abcdefghijklmnop\n{\"ok\":true}\n" } : probeOk(c)));
    const logs = await service.logs("deriver", 900);
    expect(calls.at(-1)!.args).toEqual(["system", "honcho-deriver.service", "500"]);
    expect(logs).toMatchObject({ role: "deriver", unit: "honcho-deriver.service", lines: 2 });
    expect(logs.text).not.toContain("synthetic-deny-1");
    expect(logs.text).not.toContain("synthetic-bearer-abcdefghijklmnop");
    expect(logs.redactions).toBeGreaterThanOrEqual(2);
  });

  it("plans and runs a restart on the probed server, and probes again afterwards", async () => {
    const { service, calls } = setup(c => {
      if (c.script === PROBE_SCRIPT) return { stdout: nativeProbeOutput() };
      if (c.script === RESTART_SCRIPT) return json({ ok: true, states: {} }, ["restarting synthetic-deny-1"]);
      if (c.script === HEALTH_SCRIPT) return json({ ok: true, down: [], api: "200" });
      return { code: 1 };
    });
    const plan = await service.plan("restart", { role: "api" });
    const started = await service.confirm(plan.id);
    expect(started.status).toBe("running");
    expect((await service.get()).running?.planId).toBe(plan.id);
    await service.idle();
    const run = await service.run(plan.id);
    expect(run.status).toBe("done");
    expect(run.steps[0]!.output).toBe("restarting [REDACTED]");
    expect((await service.history())[0]!.run.status).toBe("done");
    const probes = () => calls.filter(c => c.script === PROBE_SCRIPT).length;
    const before = probes();
    await service.get();
    expect(probes()).toBe(before + 1); // the cache was dropped when the run ended
  });

  it("refuses to plan when no server is set", async () => {
    const { service } = setup(probeOk, "");
    await expect(service.plan("restart", { role: "api" })).rejects.toThrow(/Set the server login/);
  });
});

describe("server rpc", () => {
  it("routes server.* to the service and turns its refusals into plain messages", async () => {
    const { bb } = fakeBb();
    const handlers: Record<string, (input: unknown) => Promise<unknown>> = {};
    const fake = { ...(bb as object), rpc: { register: (_c: unknown, h: typeof handlers) => Object.assign(handlers, h) }, onDispose: () => undefined, sdk: {} } as never;
    const { runner } = fakeRunner(probeOk);
    const server = createServerService(bb, { runner, handlers: OPS_HANDLERS, settings: { serverSsh: async () => "root@srv1" } });
    const activity = { subscribe: () => () => undefined, list: () => [], record: () => undefined };
    registerRpc(fake, { capture: {} as never, recall: {} as never, harness: {} as never, backfill: {} as never, deps: { activity } as never, server });
    expect(await handlers["server.get"]!({})).toMatchObject({ target: "root@srv1", profile: { layout: "native-systemd" } });
    await expect(handlers["server.confirm"]!({ planId: "nope" })).rejects.toMatchObject({ message: "That plan has expired or doesn't exist. Make a new one." });
    await expect(handlers["server.logs"]!({ role: "everything" })).rejects.toThrow(/Invalid input for server.logs/);
    await expect(handlers["server.logs"]!({ role: "api", lines: 501 })).rejects.toThrow(/Invalid input/);
    const plan = await handlers["server.plan"]!({ kind: "backup", input: {} }) as { id: string; steps: unknown[] };
    expect(plan.steps).toHaveLength(1);
    expect(await handlers["server.cancel"]!({ planId: plan.id })).toEqual({ ok: true, run: null });
  });
});
