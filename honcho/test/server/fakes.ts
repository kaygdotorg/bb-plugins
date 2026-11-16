// A fake Runner that records each script call and answers from a handler, plus canned probe output.
import type { RunOptions, RunResult, Runner } from "../../lib/server/ssh";
import type { ServerProfile } from "../../lib/server/types";

export interface Call { target: string; script: string; args: string[]; input?: string; timeoutMs?: number }
export type Answer = Partial<RunResult> | ((call: Call) => Partial<RunResult> | Promise<Partial<RunResult>>);

export function fakeRunner(answer: Answer = {}) {
  const calls: Call[] = [];
  const runner: Runner = async (target: string, script: string, options: RunOptions = {}) => {
    const call: Call = { target, script, args: options.args ?? [], input: options.input, timeoutMs: options.timeoutMs };
    calls.push(call);
    if (options.signal?.aborted) throw new Error("aborted");
    const out = typeof answer === "function" ? await answer(call) : answer;
    return { code: 0, stdout: "", stderr: "", timedOut: false, ...out };
  };
  return { runner, calls };
}

export const json = (value: unknown, before: string[] = []) => ({ stdout: [...before, JSON.stringify(value)].join("\n") + "\n" });

const scalars = (patch: Record<string, string> = {}) => JSON.stringify({
  hostname: "srv1", user: "root", layout: "native-systemd", version: "3.6.1", envFile: "/etc/honcho/honcho.env",
  updater: "/usr/local/sbin/honcho-update", updaterConfig: "true", diskPath: "/var/lib/pgsql", diskFree: "187214000128",
  diskTotal: "257686503424", apiHttp: "200", port: "8000", ...patch,
});

/** Synthetic output shaped like a native-systemd server's probe (no real values). */
export function nativeProbeOutput(options: { patch?: Record<string, string>; units?: string[]; health?: unknown; env?: string[] } = {}): string {
  const units = options.units ?? [
    "unit system|honcho-api.service|active|enabled|@1794500000|/etc/systemd/system/honcho-api.service",
    "unit system|honcho-deriver.service|active|enabled|@1794500000|/etc/systemd/system/honcho-deriver.service",
    "unit system|honcho-embeddings.service|active|enabled|@1794500000|/etc/systemd/system/honcho-embeddings.service",
    "unit system|honcho-mcp.service|active|enabled|@1794500000|/etc/systemd/system/honcho-mcp.service",
    "unit system|honcho-memory-health.service|inactive|static||/etc/systemd/system/honcho-memory-health.service",
    "unit system|honcho-memory-health.timer|active|enabled|@1794500000|/etc/systemd/system/honcho-memory-health.timer",
    "unit system|honcho-update.service|inactive|static||/etc/systemd/system/honcho-update.service",
    "unit system|honcho-update.timer|active|enabled|@1794500000|/etc/systemd/system/honcho-update.timer",
    "unit system|postgresql-15.service|active|enabled|@1794400000|/usr/lib/systemd/system/postgresql-15.service",
    "unit system|valkey.service|active|enabled|@1794400000|/usr/lib/systemd/system/valkey.service",
  ];
  const env = (options.env ?? ["DB_CONNECTION_URI", "LLM_OPENAI_API_KEY", "AUTH_USE_AUTH"]).map(n => `env ${n}`);
  const health = options.health === undefined
    ? [`health-file ${JSON.stringify({ checked_at: 1794846692, services: {}, queue: { pending: 0, failed: 0, historical_failed: 12, succeeded_retained: 5 }, warnings: [], ok: true })}`]
    : options.health === null ? [] : [`health-file ${JSON.stringify(options.health)}`];
  return [...units, ...health, ...env, scalars(options.patch)].join("\n") + "\n";
}

export function nativeProfile(patch: Partial<ServerProfile> = {}): ServerProfile {
  return {
    target: "root@srv1", layout: "native-systemd", hostname: "srv1", honchoVersion: "3.6.1", envFile: "/etc/honcho/honcho.env",
    envSet: ["AUTH_USE_AUTH", "DB_CONNECTION_URI"],
    services: [
      { role: "api", unit: "honcho-api.service", active: "active", enabled: true, since: null, scope: "system" },
      { role: "deriver", unit: "honcho-deriver.service", active: "active", enabled: true, since: null, scope: "system" },
      { role: "embeddings", unit: "honcho-embeddings.service", active: "active", enabled: true, since: null, scope: "system" },
      { role: "mcp", unit: "honcho-mcp.service", active: "active", enabled: true, since: null, scope: "system" },
      { role: "database", unit: "postgresql-15.service", active: "active", enabled: true, since: null, scope: "system" },
      { role: "health", unit: "honcho-memory-health.service", active: "inactive", enabled: true, since: null, scope: "system" },
      { role: "update", unit: "honcho-update.service", active: "inactive", enabled: true, since: null, scope: "system" },
    ],
    updater: { command: "/usr/local/sbin/honcho-update --run", enabled: true },
    diskFreeBytes: 100 * 1024 ** 3, diskTotalBytes: 200 * 1024 ** 3, diskPath: "/var/lib/pgsql", apiPort: 8000, apiHealthy: true,
    queue: { pending: 0, failed: 0, historicalFailed: 0, source: "health-check" }, healthCheck: { ok: true, checkedAt: null, warnings: [] },
    probedAt: "2026-11-16T00:00:00.000Z",
    ...patch,
  };
}

/** A fake bb with kv in a Map and the realtime signals recorded. */
export function fakeBb() {
  const store = new Map<string, unknown>();
  const published: Array<[string, unknown]> = [];
  const bb = {
    storage: { kv: {
      get: async <T>(key: string) => (store.has(key) ? structuredClone(store.get(key)) as T : undefined),
      set: async (key: string, value: unknown) => { store.set(key, structuredClone(value)); },
      delete: async (key: string) => { store.delete(key); },
      list: async (prefix = "") => [...store.keys()].filter(k => k.startsWith(prefix)),
    } },
    realtime: { publish: (channel: string, payload: unknown) => { published.push([channel, payload]); } },
  };
  return { bb: bb as never, store, published };
}
