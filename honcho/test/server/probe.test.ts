import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { parseProbe, probeServer, roleFromName, sinceIso } from "../../lib/server/probe";
import { PROBE_SCRIPT } from "../../lib/server/scripts/probe";
import * as ops from "../../lib/server/scripts/ops";
import { fakeRunner, nativeProbeOutput } from "./fakes";

const NOW = new Date("2026-11-16T12:00:00Z");
const result = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false });

describe("probe scripts", () => {
  it("are valid bash", () => {
    for (const [name, script] of [["probe", PROBE_SCRIPT], ...Object.entries(ops)] as Array<[string, string]>) {
      expect(() => execFileSync("bash", ["-n"], { input: script }), name).not.toThrow();
    }
  });

  it("the probe only reads: no writes, restarts, installs or env values", () => {
    const code = PROBE_SCRIPT.split("\n").filter(l => !l.trim().startsWith("#")).join("\n");
    for (const forbidden of [/systemctl[^\n|]*\b(restart|start|stop|enable|disable|daemon-reload|kill)\b/, /\brm\b/, /\bmv\b/, /\bmkdir\b/, /\btee\b/, /\bdnf\b|\bapt\b|\byum\b/, /\bpodman (run|rm|stop|start|create|pull)\b/, /cat [^\n]*honcho\.env/, /source [^\n]*env|\. [^\n]*\.env/]) {
      expect(code, String(forbidden)).not.toMatch(forbidden);
    }
    // Every redirect goes to /dev/null or stdout.
    for (const m of code.matchAll(/(?:^|\s)\d?>{1,2}\s*([^\s&|;)=]+)/gm)) expect(["/dev/null"]).toContain(m[1]);
    // The env file is only read by env_names, which prints names.
    const envNames = code.slice(code.indexOf("env_names() {"), code.indexOf("layout=none"));
    expect(envNames).toMatch(/print "env " name/);
    expect(envNames).not.toMatch(/print[^\n]*\bv\b/);
    expect(code.match(/env_names "\$envfile"/g)).toHaveLength(1);
  });

  it("prints names only from an env file", () => {
    const fn = PROBE_SCRIPT.slice(PROBE_SCRIPT.indexOf("env_names() {"), PROBE_SCRIPT.indexOf("layout=none"));
    const env = "A_KEY=synthetic-value-1\nexport B_KEY=\"x y\"\nEMPTY=\nQUOTED=\"\"\n# C=1\nlower=1\nD_2='v'\n";
    const out = execFileSync("bash", ["-c", `${fn}\nenv_names /dev/stdin`], { input: env }).toString();
    expect(out.trim().split("\n")).toEqual(["env A_KEY", "env B_KEY", "env D_2"]);
    expect(out).not.toContain("synthetic-value-1");
  });

  it("runs without error and reports no server on a machine without one", () => {
    const env = { ...process.env, HOME: "/nonexistent-r6-home", PATH: "/usr/bin:/bin" };
    // A sandbox: no quadlet dir, and no podman on PATH (the stub dir has none).
    const out = execFileSync("bash", ["-s"], { input: PROBE_SCRIPT, env }).toString();
    const last = JSON.parse(out.trim().split("\n").pop()!);
    expect(["none", "podman", "native-systemd"]).toContain(last.layout);
    expect(Object.keys(last).sort()).toEqual(["apiHttp", "diskFree", "diskPath", "diskTotal", "envFile", "hostname", "layout", "port", "updater", "updaterConfig", "user", "version"]);
  });
});

describe("parseProbe", () => {
  it("reads a native-systemd server", () => {
    const p = parseProbe("root@srv1", result(nativeProbeOutput()), NOW);
    expect(p).toMatchObject({
      target: "root@srv1", layout: "native-systemd", hostname: "srv1", honchoVersion: "3.6.1", envFile: "/etc/honcho/honcho.env",
      envSet: ["AUTH_USE_AUTH", "DB_CONNECTION_URI", "LLM_OPENAI_API_KEY"],
      updater: { command: "/usr/local/sbin/honcho-update --run", enabled: true },
      diskFreeBytes: 187214000128, diskTotalBytes: 257686503424, diskPath: "/var/lib/pgsql", apiPort: 8000, apiHealthy: true,
      queue: { pending: 0, failed: 0, historicalFailed: 12, source: "health-check" },
      healthCheck: { ok: true, checkedAt: new Date(1794846692e3).toISOString(), warnings: [] },
      probedAt: NOW.toISOString(),
    });
    expect(p.services.map(s => [s.role, s.unit, s.active, s.enabled])).toEqual([
      ["api", "honcho-api.service", "active", true],
      ["deriver", "honcho-deriver.service", "active", true],
      ["embeddings", "honcho-embeddings.service", "active", true],
      ["mcp", "honcho-mcp.service", "active", true],
      ["database", "postgresql-15.service", "active", true],
      ["cache", "valkey.service", "active", true],
      ["health", "honcho-memory-health.service", "inactive", true], // enabled is the timer's
      ["update", "honcho-update.service", "inactive", true],
    ]);
    expect(p.services[0]!.since).toBe(new Date(1794500000e3).toISOString());
    expect(p.services[0]!.scope).toBe("system");
  });

  it("marks updates off when the timer or the updater's config is off", () => {
    const off = nativeProbeOutput({ patch: { updaterConfig: "false" } });
    expect(parseProbe("h", result(off)).updater).toEqual({ command: "/usr/local/sbin/honcho-update --run", enabled: false });
    const timerOff = nativeProbeOutput().replace("honcho-update.timer|active|enabled", "honcho-update.timer|inactive|disabled");
    expect(parseProbe("h", result(timerOff)).updater!.enabled).toBe(false);
  });

  it("reads a podman server's quadlets and the database's queue", () => {
    const out = [
      "quadlet user|honcho-r6test-api|docker.io/plastic/honcho:v3.6.1",
      "unit user|honcho-r6test-api.service|active|generated|@1794500000|/run/user/1000/systemd/generator/honcho-r6test-api.service",
      "quadlet user|honcho-r6test-db|docker.io/pgvector/pgvector:pg16",
      "unit user|honcho-r6test-db.service|failed|generated||/run/user/1000/systemd/generator/honcho-r6test-db.service",
      "quadlet user|honcho-r6test-deriver|docker.io/plastic/honcho:v3.6.1",
      'queue-db {"pending" : 4, "failed" : 1}',
      "env DB_CONNECTION_URI",
      JSON.stringify({ hostname: "hd01", user: "kayg", layout: "podman", version: "v3.6.1", envFile: "/home/kayg/.config/honcho/honcho.env", updater: "", updaterConfig: "", diskPath: "/home/kayg/.local/share/containers", diskFree: "5", diskTotal: "100", apiHttp: "000", port: "18000" }),
    ].join("\n");
    const p = parseProbe("local", result(out));
    expect(p.layout).toBe("podman");
    expect(p.updater).toBeNull();
    expect(p.apiHealthy).toBe(false);
    expect(p.apiPort).toBe(18000);
    expect(p.queue).toEqual({ pending: 4, failed: 1, historicalFailed: null, source: "database" });
    expect(p.services.map(s => [s.role, s.active, s.enabled, s.scope])).toEqual([
      ["api", "active", null, "user"], ["deriver", "unknown", null, "user"], ["database", "failed", null, "user"],
    ]);
  });

  it("reads labelled containers without quadlets, and no server at all", () => {
    const out = ["container honcho-x-api|running", "container honcho-x-db|exited", JSON.stringify({ hostname: "h", user: "u", layout: "podman", version: "", envFile: "", updater: "", updaterConfig: "", diskPath: "", diskFree: "", diskTotal: "", apiHttp: "", port: "8000" })].join("\n");
    expect(parseProbe("h", result(out)).services.map(s => [s.role, s.active, s.scope])).toEqual([["api", "active", null], ["database", "inactive", null]]);
    const none = parseProbe("h", result(JSON.stringify({ hostname: "", user: "", layout: "none", version: "", envFile: "", updater: "", updaterConfig: "", diskPath: "", diskFree: "", diskTotal: "", apiHttp: "", port: "8000" })));
    expect(none).toMatchObject({ layout: "none", hostname: "h", services: [], envSet: [], diskFreeBytes: null, apiHealthy: null, queue: null, healthCheck: null });
  });

  it("drops anything in env lines that isn't a variable name", () => {
    const out = nativeProbeOutput({ env: ["GOOD", "bad name", "X=leak"] });
    expect(parseProbe("h", result(out)).envSet).toEqual(["GOOD"]);
  });

  it("maps names to roles and systemd times to ISO", () => {
    expect(["honcho-api", "honcho-r6test-deriver", "honcho-r6test-embed", "honcho-db", "postgresql-15.service", "valkey.service", "honcho-thing"].map(roleFromName))
      .toEqual(["api", "deriver", "embeddings", "database", "database", "cache", "other"]);
    expect(sinceIso("@0")).toBeNull();
    expect(sinceIso("")).toBeNull();
    expect(sinceIso("n/a")).toBeNull();
    expect(sinceIso("@1794500000")).toBe(new Date(1794500000e3).toISOString());
  });
});

describe("probeServer", () => {
  it("sends the fixed script with the workspace as $1 only when it is a plain id", async () => {
    const { runner, calls } = fakeRunner(result(nativeProbeOutput()));
    await probeServer(runner, "root@srv1", { workspace: "hermes-test" });
    await probeServer(runner, "root@srv1", { workspace: "bad workspace;rm" });
    expect(calls.map(c => [c.target, c.script === PROBE_SCRIPT, c.args])).toEqual([["root@srv1", true, ["hermes-test"]], ["root@srv1", true, []]]);
  });

  it("explains an ssh failure in plain words", async () => {
    const { runner } = fakeRunner({ code: 255, stdout: "", stderr: "root@srv1: Permission denied (publickey)." });
    await expect(probeServer(runner, "root@srv1")).rejects.toThrow("Can't log in to root@srv1 over SSH. The server refused the login: check that your SSH key is allowed.");
  });
});
