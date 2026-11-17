// The read-only probe (Q65): runs PROBE_SCRIPT on the server and turns its output into a ServerProfile.
import { lastJson, SAFE_ARG, ServerScriptError, type RunResult, type Runner } from "./ssh.js";
import { PROBE_SCRIPT } from "./scripts/probe.js";
import type { PodmanOwner, ServerAccount, ServerLayout, ServerProfile, ServerQueue, ServiceState } from "./types.js";

export const PROBE_TIMEOUT_MS = 45_000;

interface ProbeScalars {
  hostname: string; user: string; layout: string; version: string; envFile: string; updater: string;
  updaterConfig: string; diskPath: string; diskFree: string; diskTotal: string; apiHttp: string; port: string;
}
interface UnitLine { scope: string; id: string; active: string; file: string; since: string; fragment: string }

const NATIVE_ROLES: Record<string, ServiceState["role"]> = {
  "honcho-api.service": "api", "honcho-deriver.service": "deriver", "honcho-embeddings.service": "embeddings",
  "honcho-mcp.service": "mcp", "honcho-memory-health.service": "health", "honcho-update.service": "update",
};
/** Services the timer runs: their enabled state is the timer's. */
const TIMERS: Record<string, string> = { "honcho-memory-health.service": "honcho-memory-health.timer", "honcho-update.service": "honcho-update.timer" };
const ROLE_ORDER: ServiceState["role"][] = ["api", "deriver", "embeddings", "mcp", "database", "cache", "health", "update", "other"];

/** The role a unit or container name stands for, from its last part: honcho-r6test-api -> api. */
export function roleFromName(name: string): ServiceState["role"] {
  const base = name.replace(/\.(service|container)$/, "");
  if (/^(postgresql|postgres)/.test(base)) return "database";
  if (/^(valkey|redis)/.test(base)) return "cache";
  const last = base.split("-").pop() ?? "";
  switch (last) {
    case "api": return "api";
    case "deriver": case "worker": return "deriver";
    case "embeddings": case "embed": case "tei": return "embeddings";
    case "mcp": return "mcp";
    case "db": case "database": case "postgres": case "pg": return "database";
    case "cache": case "redis": case "valkey": return "cache";
    case "health": return "health";
    case "update": return "update";
    default: return "other";
  }
}

function active(value: string): ServiceState["active"] {
  return value === "active" || value === "inactive" || value === "failed" || value === "activating" ? value : value === "reloading" ? "active" : value === "deactivating" ? "inactive" : "unknown";
}
function enabled(fileState: string | undefined): boolean | null {
  if (fileState === undefined) return null;
  if (fileState === "enabled" || fileState === "enabled-runtime" || fileState === "linked" || fileState === "alias") return true;
  if (fileState === "disabled" || fileState === "masked" || fileState === "masked-runtime") return false;
  return null; // static, generated, transient, indirect: no install state of its own
}
/** `@1794846692` (systemd --timestamp=unix) or a systemd date string; empty and "n/a" are null. */
export function sinceIso(value: string): string | null {
  const v = value.trim();
  if (!v || v === "n/a" || v === "0") return null;
  if (/^@\d+$/.test(v)) { const s = Number(v.slice(1)); return s > 0 ? new Date(s * 1000).toISOString() : null; }
  const parsed = Date.parse(v.replace(/^[A-Z][a-z]{2} /, ""));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}
const num = (value: string): number | null => /^\d+$/.test(value) ? Number(value) : null;
const count = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
function json(text: string): Record<string, unknown> | null {
  try { const v = JSON.parse(text); return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; }
}

/** Parses the probe's output. Pure, so tests feed it canned output. */
export function parseProbe(target: string, result: RunResult, now = new Date()): ServerProfile {
  const scalars = lastJson<ProbeScalars>(result);
  const lines = result.stdout.split("\n");
  const tagged = (tag: string) => lines.filter(l => l.startsWith(`${tag} `)).map(l => l.slice(tag.length + 1));
  const units = new Map<string, UnitLine>();
  for (const line of tagged("unit")) {
    const [scope = "", id = "", act = "", file = "", since = "", fragment = ""] = line.split("|");
    if (id) units.set(id, { scope, id, active: act, file, since, fragment });
  }
  const layout: ServerLayout = scalars.layout === "native-systemd" || scalars.layout === "podman" ? scalars.layout : "none";

  const services: ServiceState[] = [];
  const fromUnit = (u: UnitLine, role: ServiceState["role"], enabledFrom?: string): ServiceState => ({
    role, unit: u.id, active: active(u.active), enabled: enabled(enabledFrom !== undefined ? units.get(enabledFrom)?.file : u.file), since: sinceIso(u.since),
    scope: u.scope === "user" ? "user" : "system",
  });
  if (layout === "native-systemd") {
    for (const u of units.values()) {
      if (u.id.endsWith(".timer")) continue;
      const role = NATIVE_ROLES[u.id] ?? roleFromName(u.id);
      services.push(fromUnit(u, role, TIMERS[u.id]));
    }
  } else if (layout === "podman") {
    for (const line of tagged("quadlet")) {
      const [, name = ""] = line.split("|");
      if (!name) continue;
      const u = units.get(`${name}.service`);
      services.push(u ? fromUnit(u, roleFromName(name)) : { role: roleFromName(name), unit: `${name}.service`, active: "unknown", enabled: null, since: null, scope: line.startsWith("system|") ? "system" : "user" });
    }
    for (const line of tagged("container")) {
      const [name = "", state = ""] = line.split("|");
      if (!name) continue;
      services.push({ role: roleFromName(name), unit: name, active: state === "running" ? "active" : state === "exited" || state === "stopped" || state === "created" ? "inactive" : "unknown", enabled: null, since: null, scope: null });
    }
  }
  services.sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) || a.unit.localeCompare(b.unit));

  const envSet = [...new Set(tagged("env").filter(n => /^[A-Z][A-Z0-9_]*$/.test(n)))].sort();

  let queue: ServerQueue | null = null;
  let healthCheck: ServerProfile["healthCheck"] = null;
  const api = tagged("queue-api").map(json).find(Boolean);
  if (api) queue = { pending: count(api.pending_work_units), failed: null, historicalFailed: null, source: "api" };
  const db = tagged("queue-db").map(json).find(Boolean);
  if (db) queue = { pending: queue?.pending ?? count(db.pending), failed: count(db.failed), historicalFailed: null, source: "database" };
  const health = tagged("health-file").map(json).find(Boolean);
  if (health) {
    const q = (health.queue && typeof health.queue === "object" ? health.queue : {}) as Record<string, unknown>;
    if (!("database_error" in q)) queue = { pending: queue?.source === "api" ? queue.pending : count(q.pending), failed: count(q.failed), historicalFailed: count(q.historical_failed), source: "health-check" };
    const at = typeof health.checked_at === "number" ? new Date(health.checked_at * 1000).toISOString() : null;
    const warnings = Array.isArray(health.warnings) ? health.warnings.filter((w): w is string => typeof w === "string").slice(0, 10).map(w => w.slice(0, 300)) : [];
    healthCheck = { ok: health.ok === true, checkedAt: at, warnings };
  }

  const accounts: ServerAccount[] = tagged("account").flatMap(line => {
    const [name = "", exists = "", ours = ""] = line.split("|");
    return /^[a-z_][a-z0-9_-]{0,31}$/.test(name) ? [{ name, exists: exists === "1", ours: ours === "1" }] : [];
  });
  let podman: PodmanOwner | null = null;
  const owner = tagged("podman-owner")[0];
  if (layout === "podman" && owner) {
    const [user = "", prefix = ""] = owner.split("|");
    podman = { user: user || scalars.user, prefix: /^[a-z][a-z0-9-]{0,30}-$/.test(prefix) ? prefix : "honcho-", nativeKept: tagged("native-kept").length > 0 };
  }

  const timer = units.get("honcho-update.timer");
  const updater = layout === "native-systemd" && scalars.updater
    ? { command: `${scalars.updater} --run`, enabled: enabled(timer?.file) === true && scalars.updaterConfig !== "false" }
    : null;

  return {
    target,
    layout,
    hostname: scalars.hostname || target,
    honchoVersion: scalars.version || null,
    envFile: scalars.envFile || null,
    envSet,
    services,
    updater,
    diskFreeBytes: num(scalars.diskFree),
    diskTotalBytes: num(scalars.diskTotal),
    diskPath: scalars.diskPath || null,
    user: scalars.user || null,
    apiPort: num(scalars.port),
    apiHealthy: scalars.apiHttp ? scalars.apiHttp === "200" : null,
    queue,
    healthCheck,
    podman,
    accounts,
    probedAt: now.toISOString(),
  };
}

/** Runs the read-only probe. Throws ServerScriptError when the server can't be reached or the script fails. */
export async function probeServer(runner: Runner, target: string, options: { workspace?: string; signal?: AbortSignal } = {}): Promise<ServerProfile> {
  const args = options.workspace && SAFE_ARG.test(options.workspace) && /^[A-Za-z0-9_-]+$/.test(options.workspace) ? [options.workspace] : [];
  const result = await runner(target, PROBE_SCRIPT, { args, timeoutMs: PROBE_TIMEOUT_MS, signal: options.signal });
  try { return parseProbe(target, result); }
  catch (error) {
    // ssh exits 255 for its own failures (no route, refused, no key); say so in plain words.
    if (result.code === 255 && target !== "local") throw new ServerScriptError(`Can't log in to ${target} over SSH. ${sshHint(result.stderr)}`.trim(), result);
    throw error;
  }
}

/** One short, plain line from ssh's error output. */
export function sshHint(stderr: string): string {
  const text = stderr.toLowerCase();
  if (text.includes("permission denied")) return "The server refused the login: check that your SSH key is allowed.";
  if (text.includes("could not resolve")) return "That host name isn't known.";
  if (text.includes("connection refused")) return "Nothing answers on its SSH port.";
  if (text.includes("timed out")) return "The server didn't answer in time.";
  if (text.includes("host key verification failed")) return "Its host key isn't trusted yet: log in once from a terminal.";
  return "";
}
