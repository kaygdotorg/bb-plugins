// Server problems (Q63) from a probed profile, each with one fix where one exists. Pure.
import type { ServerProblem, ServerProfile, ServiceState } from "./types.js";

export const LOW_DISK_RATIO = 0.10;
export const LOW_DISK_BYTES = 5 * 1024 ** 3;

const ROLE_WORDS: Record<ServiceState["role"], string> = {
  api: "The server's API", deriver: "The background processor", embeddings: "The embedding model", mcp: "The MCP server",
  database: "The database", cache: "The cache", health: "The health check", update: "The updater", other: "A server service",
};
/** Services that run all the time; the health check and the updater are timer jobs. */
const LONG_RUNNING = new Set<ServiceState["role"]>(["api", "deriver", "embeddings", "mcp", "database", "cache", "other"]);

export function roleWords(role: ServiceState["role"]): string { return ROLE_WORDS[role]; }

function gib(bytes: number): string {
  const g = bytes / 1024 ** 3;
  return g >= 10 ? `${Math.round(g)} GB` : `${g.toFixed(1)} GB`;
}

/** When the probe failed: the one problem, with the setting as its fix. */
export function unreachableProblem(target: string, message: string): ServerProblem {
  return { kind: "unreachable", tone: "critical", text: `Can't reach your server (${target}). ${message}`.trim(), fix: { label: "Check the server login", action: "settings" } };
}

export function serverProblems(profile: ServerProfile): ServerProblem[] {
  const out: ServerProblem[] = [];
  if (profile.layout === "none") return out;

  for (const s of profile.services) {
    if (!LONG_RUNNING.has(s.role)) continue;
    if (s.active === "failed" || s.active === "inactive") {
      out.push({ kind: "service-down", tone: "critical", role: s.role, text: `${ROLE_WORDS[s.role]} isn't running (${s.unit}).`, fix: { label: "Restart it", action: `restart:${s.role}` } });
    }
  }
  if (profile.apiHealthy === false && !out.some(p => p.role === "api")) {
    out.push({ kind: "service-down", tone: "critical", role: "api", text: "The server's API is running but doesn't answer its health check.", fix: { label: "Restart it", action: "restart:api" } });
  }

  const failed = profile.queue?.failed ?? 0;
  if (failed > 0) {
    out.push({ kind: "failed-jobs", tone: "warning", role: "deriver", text: `${failed.toLocaleString("en-US")} processing ${failed === 1 ? "job has" : "jobs have"} failed. Memory from those messages wasn't learned.`, fix: { label: "Show logs", action: "logs:deriver" } });
  }

  // hd02's check fails whenever jobs failed, so failed jobs already explain a failing check.
  const health = profile.services.find(s => s.role === "health");
  if ((health?.active === "failed" || profile.healthCheck?.ok === false) && failed === 0) {
    out.push({ kind: "health-failing", tone: "warning", role: "health", text: "The server's own health check is failing.", fix: { label: "Show logs", action: "logs:health" } });
  }

  const update = profile.services.find(s => s.role === "update");
  if (profile.updater && !profile.updater.enabled) {
    out.push({ kind: "updates-off", tone: "warning", role: "update", text: "Automatic updates are switched off on the server.", fix: { label: "Update now", action: "upgrade" } });
  }
  if (update?.active === "failed") {
    out.push({ kind: "update-failed", tone: "warning", role: "update", text: "The server's last update didn't finish.", fix: { label: "Show logs", action: "logs:update" } });
  }

  const free = profile.diskFreeBytes;
  const total = profile.diskTotalBytes ?? null;
  if (free !== null && (free < LOW_DISK_BYTES || (total !== null && total > 0 && free / total < LOW_DISK_RATIO))) {
    const pct = total ? ` (${Math.round((free / total) * 100)}%)` : "";
    out.push({ kind: "low-disk", tone: free < LOW_DISK_BYTES ? "critical" : "warning", text: `The server is low on disk: ${gib(free)} free${pct}${profile.diskPath ? ` on ${profile.diskPath}` : ""}.`, fix: null });
  }

  const rank = (p: ServerProblem) => (p.tone === "critical" ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b));
}
