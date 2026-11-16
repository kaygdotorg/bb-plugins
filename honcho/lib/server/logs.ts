// The journal tail for one service (Q63), redacted before it reaches the page.
import { LOGS_SCRIPT } from "./scripts/ops.js";
import { ServerScriptError, type Runner } from "./ssh.js";
import type { ServerLogs, ServerProfile, ServiceState } from "./types.js";

export const MAX_LOG_LINES = 500;


export async function serverLogs(
  runner: Runner, profile: ServerProfile, role: ServiceState["role"], lines: number,
  redact: (text: string) => { text: string; count: number },
): Promise<ServerLogs> {
  const service = profile.services.find(s => s.role === role && s.scope !== null && s.scope !== undefined)
    ?? profile.services.find(s => s.role === role);
  if (!service) throw new ServerScriptError("This server has no such service.");
  if (!service.scope) throw new ServerScriptError("That service isn't run by systemd here, so its logs aren't in the journal.");
  const n = Math.max(1, Math.min(MAX_LOG_LINES, Math.floor(lines) || 1));
  const result = await runner(profile.target, LOGS_SCRIPT, { args: [service.scope, service.unit, String(n)], timeoutMs: 30_000 });
  const out = result.stdout.trimEnd().split("\n");
  if (out[out.length - 1]?.startsWith("{")) out.pop();
  else throw new ServerScriptError(result.timedOut ? "The server took too long to answer." : "The server didn't send its logs.", result);
  const kept = out.slice(-n);
  const { text, count } = redact(kept.join("\n"));
  return { role, unit: service.unit, text, lines: kept.length, redactions: count };
}
