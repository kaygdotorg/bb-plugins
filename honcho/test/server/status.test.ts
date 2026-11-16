import { describe, expect, it } from "vitest";
import { serverProblems, unreachableProblem } from "../../lib/server/status";
import type { ServiceState } from "../../lib/server/types";
import { nativeProfile } from "./fakes";

const withService = (role: ServiceState["role"], patch: Partial<ServiceState>) => {
  const p = nativeProfile();
  p.services = p.services.map(s => (s.role === role ? { ...s, ...patch } : s));
  return p;
};

describe("serverProblems", () => {
  it("is empty for a healthy server and for no server", () => {
    expect(serverProblems(nativeProfile())).toEqual([]);
    expect(serverProblems(nativeProfile({ layout: "none", services: [], updater: null, diskFreeBytes: 1 }))).toEqual([]);
  });

  it("names a service that's down, with a restart", () => {
    expect(serverProblems(withService("deriver", { active: "failed" }))).toEqual([
      { kind: "service-down", tone: "critical", role: "deriver", text: "The background processor isn't running (honcho-deriver.service).", fix: { label: "Restart it", action: "restart:deriver" } },
    ]);
    // A oneshot timer job that's inactive is normal.
    expect(serverProblems(withService("health", { active: "inactive" }))).toEqual([]);
  });

  it("reports an API that runs but fails /health", () => {
    expect(serverProblems(nativeProfile({ apiHealthy: false }))).toMatchObject([{ kind: "service-down", role: "api", fix: { action: "restart:api" } }]);
  });

  it("counts failed jobs, and a failing check they explain once", () => {
    const p = nativeProfile({ queue: { pending: 0, failed: 2, historicalFailed: 9000, source: "health-check" }, healthCheck: { ok: false, checkedAt: null, warnings: [] } });
    p.services = p.services.map(s => (s.role === "health" ? { ...s, active: "failed" } : s));
    expect(serverProblems(p)).toEqual([
      { kind: "failed-jobs", tone: "warning", role: "deriver", text: "2 processing jobs have failed. Memory from those messages wasn't learned.", fix: { label: "Show logs", action: "logs:deriver" } },
    ]);
  });

  it("reports a failing health check, updates off and a failed update", () => {
    const p = withService("health", { active: "failed" });
    p.updater = { command: "x --run", enabled: false };
    p.services = p.services.map(s => (s.role === "update" ? { ...s, active: "failed" } : s));
    expect(serverProblems(p).map(x => [x.kind, x.fix?.action])).toEqual([
      ["health-failing", "logs:health"], ["updates-off", "upgrade"], ["update-failed", "logs:update"],
    ]);
  });

  it("flags low disk below 10% or 5 GB", () => {
    const GB = 1024 ** 3;
    expect(serverProblems(nativeProfile({ diskFreeBytes: 15 * GB, diskTotalBytes: 200 * GB }))[0]).toMatchObject({ kind: "low-disk", tone: "warning", text: "The server is low on disk: 15 GB free (8%) on /var/lib/pgsql.", fix: null });
    expect(serverProblems(nativeProfile({ diskFreeBytes: 4 * GB, diskTotalBytes: 20 * GB }))[0]).toMatchObject({ kind: "low-disk", tone: "critical", text: "The server is low on disk: 4.0 GB free (20%) on /var/lib/pgsql." });
    expect(serverProblems(nativeProfile({ diskFreeBytes: 30 * GB, diskTotalBytes: 200 * GB }))).toEqual([]);
  });

  it("puts critical problems first", () => {
    const p = withService("api", { active: "failed" });
    p.updater = { command: "x", enabled: false };
    expect(serverProblems(p).map(x => x.kind)).toEqual(["service-down", "updates-off"]);
  });

  it("explains an unreachable server with the setting as the fix", () => {
    expect(unreachableProblem("root@srv1", "Can't log in.")).toEqual({ kind: "unreachable", tone: "critical", text: "Can't reach your server (root@srv1). Can't log in.", fix: { label: "Check the server login", action: "settings" } });
  });
});
