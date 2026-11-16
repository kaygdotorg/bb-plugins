import { describe, expect, it } from "vitest";
import { createChangeEngine } from "../../lib/server/changes";
import { nativeBackupHandler, nativeUpgradeHandler, OPS_HANDLERS, restartHandler } from "../../lib/server/ops-handlers";
import { HEALTH_SCRIPT, NATIVE_BACKUP_SCRIPT, NATIVE_UPDATE_REPORT_SCRIPT, NATIVE_UPDATE_SCRIPT, RESTART_SCRIPT } from "../../lib/server/scripts/ops";
import type { ServerProfile } from "../../lib/server/types";
import { fakeBb, fakeRunner, json, nativeProfile, type Answer, type Call } from "./fakes";

const NAMES = new Map<string, string>([[RESTART_SCRIPT, "restart"], [HEALTH_SCRIPT, "health"], [NATIVE_BACKUP_SCRIPT, "backup"], [NATIVE_UPDATE_SCRIPT, "update"], [NATIVE_UPDATE_REPORT_SCRIPT, "report"]]);
const name = (c: Call) => NAMES.get(c.script) ?? "?";

function setup(answer: Answer, profile: ServerProfile = nativeProfile()) {
  const { bb } = fakeBb();
  const { runner, calls } = fakeRunner(answer);
  const engine = createChangeEngine({
    kv: (bb as any).storage.kv, runner, handlers: OPS_HANDLERS,
    current: async () => ({ target: "root@srv1", profile }), publish: () => undefined, redact: t => t,
  });
  const go = async (kind: "restart" | "backup" | "upgrade", input: unknown = {}) => {
    const plan = await engine.plan(kind, input);
    await engine.confirm(plan.id); await engine.idle();
    return { plan, run: await engine.run(plan.id) };
  };
  return { engine, calls, go };
}

const ok = (c: Call) => {
  switch (name(c)) {
    case "restart": return json({ ok: true, states: Object.fromEntries(c.args.slice(1).map(u => [u, "active"])) }, [`restarting ${c.args[1]}`]);
    case "health": return json({ ok: true, down: [], api: "200" }, ["all units active, API health 200"]);
    case "backup": return json({ ok: true, path: "/var/backups/honcho/20261116T100000Z.dump", size: 5_242_880, removed: 1 }, ["dumping database"]);
    case "update": return json({ ok: true, code: 0, version: "3.7.0" }, ["honcho-update: updated"]);
    case "report": return json({ state: "successful", run: "successful", rollbackRelease: "/var/lib/honcho/update/releases/v3.6.1-x-rollback", version: "3.6.1" });
    default: return { code: 1 };
  }
};

describe("restart", () => {
  it("restarts one service, then checks it with the API's health", async () => {
    const { calls, go } = setup(ok);
    const { plan, run } = await go("restart", { role: "deriver" });
    expect(plan).toMatchObject({ title: "Restart the background processor", backup: null, confirmText: null, steps: [{ id: "restart:honcho-deriver.service" }, { id: "check" }] });
    expect(run.status).toBe("done");
    expect(calls.map(c => [name(c), c.target, c.args])).toEqual([
      ["restart", "root@srv1", ["system", "honcho-deriver.service"]],
      ["health", "root@srv1", ["system", "8000", "90", "honcho-deriver.service"]],
    ]);
    expect(run.steps[0]!.output).toContain("restarting honcho-deriver.service");
  });

  it("restarts all app services (not the database), embeddings first", async () => {
    const { calls, go } = setup(ok);
    const { plan } = await go("restart", { role: "all" });
    expect(plan.steps.map(s => s.id)).toEqual(["restart:honcho-embeddings.service", "restart:honcho-api.service", "restart:honcho-deriver.service", "restart:honcho-mcp.service", "check"]);
    expect(calls.at(-1)!.args).toEqual(["system", "8000", "90", "honcho-embeddings.service", "honcho-api.service", "honcho-deriver.service", "honcho-mcp.service"]);
  });

  it("checks a database restart by its unit only, and uses the user scope for podman", async () => {
    const { calls, go } = setup(ok);
    await go("restart", { role: "database" });
    expect(calls.at(-1)!.args).toEqual(["system", "0", "90", "postgresql-15.service"]);
    const podman = nativeProfile({ layout: "podman", updater: null, apiPort: 18000, services: [{ role: "api", unit: "honcho-r6test-api.service", active: "active", enabled: null, since: null, scope: "user" }] });
    const p = setup(ok, podman);
    await p.go("restart", { role: "api" });
    expect(p.calls.map(c => c.args)).toEqual([["user", "honcho-r6test-api.service"], ["user", "18000", "90", "honcho-r6test-api.service"]]);
  });

  it("fails the run when the service doesn't come back", async () => {
    const { go } = setup(c => (name(c) === "health" ? json({ ok: false, down: ["honcho-api.service"], api: "502" }) : ok(c)));
    const { run } = await go("restart", { role: "api" });
    expect(run.status).toBe("failed");
    expect(run.error).toBe("The server didn't come back healthy. Still down: honcho-api.service. The API's health check answered 502.");
  });

  it("refuses what it can't restart", () => {
    expect(() => restartHandler.plan({ role: "cache" }, nativeProfile())).toThrow(/no cache service/);
    expect(() => restartHandler.plan({ role: "api" }, nativeProfile({ layout: "none", services: [] }))).toThrow(/no Honcho server/);
    expect(() => restartHandler.plan({ role: "api" }, nativeProfile({ services: [{ role: "api", unit: "c", active: "active", enabled: null, since: null, scope: null }] }))).toThrow(/isn't run by systemd/);
    expect(() => restartHandler.parse({ role: "api; rm -rf /" })).toThrow();
  });
});

describe("native backup", () => {
  it("dumps with the env file read on the server, and reports the path and size", async () => {
    const { calls, go } = setup(ok);
    const { plan, run } = await go("backup");
    expect(plan.steps.map(s => s.id)).toEqual(["backup"]);
    expect(calls.map(c => [name(c), c.args, c.input])).toEqual([["backup", ["/etc/honcho/honcho.env", "/var/backups/honcho", "5"], undefined]]);
    expect(run.steps[0]!.output).toContain("Saved /var/backups/honcho/20261116T100000Z.dump (5.0 MB). Keeping the newest 5.");
  });

  it("never prints the connection string", () => {
    expect(NATIVE_BACKUP_SCRIPT).not.toMatch(/echo[^\n]*\$(uri|pass|PGPASSWORD|auth)\b/);
    expect(NATIVE_BACKUP_SCRIPT).toMatch(/export PGPASSWORD=/);
    expect(NATIVE_BACKUP_SCRIPT).not.toMatch(/pg_dump[^\n]*\$uri/);
  });

  it("only applies to a native server whose env sets DB_CONNECTION_URI", () => {
    expect(() => nativeBackupHandler.plan({}, nativeProfile({ layout: "podman" }))).toThrow(/systemd services/);
    expect(() => nativeBackupHandler.plan({}, nativeProfile({ envSet: [] }))).toThrow(/DB_CONNECTION_URI/);
  });

  it("fails cleanly when the dump fails", async () => {
    const { go } = setup(c => (name(c) === "backup" ? json({ ok: false, error: "dump" }, ["the dump is empty or unreadable"]) : ok(c)));
    const { run } = await go("backup");
    expect(run).toMatchObject({ status: "failed", error: "The database dump failed. Nothing was changed." });
  });
});

describe("native upgrade", () => {
  it("backs up, runs the server's own updater, then checks the services and the API", async () => {
    const { calls, go } = setup(ok);
    const { plan, run } = await go("upgrade");
    expect(plan).toMatchObject({ title: "Update Honcho (now 3.6.1)", confirmText: null, steps: [{ id: "backup" }, { id: "update" }, { id: "health" }] });
    expect(plan.backup).toMatch(/database dump/);
    expect(plan.rollback).toMatch(/puts the previous release and database back by itself/);
    expect(run.status).toBe("done");
    expect(calls.map(name)).toEqual(["backup", "update", "health"]);
    expect(calls[1]!.args).toEqual([]);
    expect(calls[1]!.timeoutMs).toBeGreaterThanOrEqual(3 * 3600_000);
    expect(calls[2]!.args).toEqual(["system", "8000", "180", "honcho-embeddings.service", "honcho-api.service", "honcho-deriver.service", "honcho-mcp.service"]);
    expect(run.steps[1]!.output).toContain("Honcho is now 3.7.0.");
  });

  it("reports the updater's own rollback when it fails and the old version still runs", async () => {
    const { calls, go } = setup(c => (name(c) === "update" ? json({ ok: false, code: 2, version: "3.6.1" }, ["honcho-update: refused: something"]) : ok(c)));
    const { run } = await go("upgrade");
    expect(calls.map(name)).toEqual(["backup", "update", "report"]);
    expect(run.status).toBe("rolled-back");
    expect(run.error).toBe("The updater stopped (exit 2). Its log is above.");
    expect(run.steps.at(-1)!.output).toContain("The server still runs 3.6.1: the updater put things back.");
  });

  it("says a failed check after a finished update needs a manual step", async () => {
    const { go } = setup(c => (name(c) === "health" ? json({ ok: false, down: [], api: "500" }) : ok(c)));
    const { run } = await go("upgrade");
    expect(run.status).toBe("failed");
    expect(run.steps.at(-1)!.output).toContain("The previous release is kept at /var/lib/honcho/update/releases/v3.6.1-x-rollback; putting it back is a manual step.");
  });

  it("does nothing more when the first backup fails", async () => {
    const { calls, go } = setup(c => (name(c) === "backup" ? json({ ok: false }) : ok(c)));
    const { run } = await go("upgrade");
    expect(calls.map(name)).toEqual(["backup"]);
    expect(run.status).toBe("rolled-back");
    expect(run.steps.at(-1)!.output).toBe("Nothing changed on the server.");
  });

  it("applies only to a native server with its own updater", () => {
    expect(() => nativeUpgradeHandler.plan({}, nativeProfile({ updater: null }))).toThrow(/no update command/);
    expect(() => nativeUpgradeHandler.plan({}, nativeProfile({ layout: "podman" }))).toThrow(/systemd/);
  });
});
