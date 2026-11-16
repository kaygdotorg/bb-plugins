// The ops slice's change handlers (Q63, Q67): restart (one service or all), the native backup,
// and the native upgrade through the server's own `honcho-update --run`. Podman backup and upgrade
// are the bootstrap slice's; they share the kinds, and the engine picks the handler whose plan()
// accepts the server's layout.
import { z } from "zod";
import { lastJson, ServerScriptError, type RunResult } from "./ssh.js";
import { HEALTH_SCRIPT, NATIVE_BACKUP_SCRIPT, NATIVE_UPDATE_REPORT_SCRIPT, NATIVE_UPDATE_SCRIPT, RESTART_SCRIPT } from "./scripts/ops.js";
import { roleWords } from "./status.js";
import type { ChangeContext, ChangeHandler, ServerProfile, ServiceState } from "./types.js";

export const NATIVE_BACKUP_DIR = "/var/backups/honcho";
export const KEEP_BACKUPS = 5;
/** Services that run all the time and that a restart covers ("all" leaves out the database and cache). */
export const APP_ROLES: ServiceState["role"][] = ["embeddings", "api", "deriver", "mcp"];
const RESTARTABLE = ["api", "deriver", "embeddings", "mcp", "database", "cache", "other"] as const;

const MINUTE = 60_000;

export function humanBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}

/** Runs one script for a step: its progress lines go to the step log, its last-line JSON comes back. */
export async function runLogged<T>(ctx: ChangeContext, script: string, args: string[], timeoutMs: number): Promise<{ data: T | null; result: RunResult }> {
  const result = await ctx.runner(ctx.target, script, { args, timeoutMs, signal: ctx.signal });
  const lines = result.stdout.trimEnd().split("\n");
  let data: T | null = null;
  try { data = lastJson<T>(result); lines.pop(); } catch { /* no JSON: the whole output is progress */ }
  const progress = [...lines, ...result.stderr.trim().split("\n")].filter(l => l.trim()).join("\n");
  if (progress) ctx.log(progress);
  if (result.timedOut) throw new ServerScriptError("The server took too long to answer.", result);
  return { data, result };
}

function scopeOf(s: ServiceState): "system" | "user" {
  return s.scope === "user" ? "user" : "system";
}
function appUnits(profile: ServerProfile): ServiceState[] {
  return APP_ROLES.flatMap(role => profile.services.filter(s => s.role === role && s.scope !== null));
}

async function healthCheck(ctx: ChangeContext, units: ServiceState[], waitSeconds: number, api = true): Promise<void> {
  if (!units.length) return;
  const scope = scopeOf(units[0]!);
  const port = api ? String(ctx.profile.apiPort ?? 8000) : "0";
  const { data } = await runLogged<{ ok: boolean; down: string[]; api: string }>(ctx, HEALTH_SCRIPT, [scope, port, String(waitSeconds), ...units.map(u => u.unit)], (waitSeconds + 60) * 1000);
  if (!data?.ok) {
    const down = data?.down?.length ? ` Still down: ${data.down.join(", ")}.` : "";
    throw new Error(`The server didn't come back healthy.${down}${data && api && data.api !== "200" ? ` The API's health check answered ${data.api || "nothing"}.` : ""}`);
  }
}

// ---------- restart ----------

const restartInput = z.object({ role: z.enum([...RESTARTABLE, "all"]) }).strict();
type RestartInput = z.infer<typeof restartInput>;

function restartTargets(input: RestartInput, profile: ServerProfile): ServiceState[] {
  if (profile.layout === "none") throw new Error("There's no Honcho server on this login to restart.");
  const units = input.role === "all" ? appUnits(profile) : profile.services.filter(s => s.role === input.role);
  if (!units.length) throw new Error(input.role === "all" ? "This server has no services the plugin can restart." : `This server has no ${roleWords(input.role).replace(/^The /, "").toLowerCase()} service.`);
  if (units.some(u => u.scope === null)) throw new Error("That service isn't run by systemd here, so the plugin can't restart it.");
  return units;
}

export const restartHandler: ChangeHandler<RestartInput> = {
  kind: "restart",
  parse: input => restartInput.parse(input ?? {}),
  plan(input, profile) {
    const units = restartTargets(input, profile);
    const steps = units.map(u => ({ id: `restart:${u.unit}`, title: `Restart ${u.unit}`, detail: roleWords(u.role) }));
    const checked = units.filter(u => APP_ROLES.includes(u.role));
    steps.push({ id: "check", title: "Check that it's running", detail: checked.some(u => u.role === "api") ? "Each service is active and the API answers its health check." : "Each service is active." });
    return {
      kind: "restart",
      title: input.role === "all" ? "Restart the server's services" : `Restart ${roleWords(input.role).replace(/^The /, "the ")}`,
      steps, backup: null,
      rollback: "Nothing to undo: a restart changes no files or settings.",
      confirmText: null,
    };
  },
  async run(stepId, input, ctx) {
    const units = restartTargets(input, ctx.profile);
    if (stepId === "check") {
      // The API's health check counts only when an app service restarted; a database restart alone checks its unit.
      const app = units.filter(u => APP_ROLES.includes(u.role));
      return healthCheck(ctx, app.length ? app : units, 90, app.length > 0);
    }
    const unit = units.find(u => `restart:${u.unit}` === stepId);
    if (!unit) throw new Error(`Unknown step ${stepId}.`);
    const { data } = await runLogged<{ ok: boolean; states: Record<string, string> }>(ctx, RESTART_SCRIPT, [scopeOf(unit), unit.unit], 3 * MINUTE);
    if (!data?.ok) throw new Error(`${unit.unit} didn't restart.`);
  },
};

// ---------- native backup ----------

const emptyInput = z.object({}).strict();
type Empty = z.infer<typeof emptyInput>;

function requireNativeDb(profile: ServerProfile): string {
  if (profile.layout !== "native-systemd") throw new Error("This backup is for servers set up with systemd services.");
  if (!profile.envFile || !profile.envSet.includes("DB_CONNECTION_URI")) throw new Error("The server's env file doesn't set DB_CONNECTION_URI, so the plugin can't find the database.");
  return profile.envFile;
}

async function nativeBackup(ctx: ChangeContext): Promise<void> {
  const envFile = requireNativeDb(ctx.profile);
  const { data } = await runLogged<{ ok: boolean; path?: string; size?: number; removed?: number; error?: string }>(ctx, NATIVE_BACKUP_SCRIPT, [envFile, NATIVE_BACKUP_DIR, String(KEEP_BACKUPS)], 2 * 60 * MINUTE);
  if (!data?.ok || !data.path) throw new Error("The database dump failed. Nothing was changed.");
  ctx.log(`Saved ${data.path} (${humanBytes(data.size ?? 0)}). Keeping the newest ${KEEP_BACKUPS}.`);
}

const BACKUP_STEP = { id: "backup", title: "Take a database dump", detail: `pg_dump to ${NATIVE_BACKUP_DIR}/<time>.dump; the newest ${KEEP_BACKUPS} are kept.` };

export const nativeBackupHandler: ChangeHandler<Empty> = {
  kind: "backup",
  parse: input => emptyInput.parse(input ?? {}),
  plan(_input, profile) {
    requireNativeDb(profile);
    return {
      kind: "backup", title: "Back up the database", steps: [BACKUP_STEP], backup: null,
      rollback: "Nothing to undo: a failed dump is deleted and nothing else changes.", confirmText: null,
    };
  },
  async run(stepId, _input, ctx) {
    if (stepId !== "backup") throw new Error(`Unknown step ${stepId}.`);
    await nativeBackup(ctx);
  },
};

// ---------- native upgrade ----------

interface UpdateReport { state: string; run: string; rollbackRelease: string; version: string }

export const nativeUpgradeHandler: ChangeHandler<Empty> = {
  kind: "upgrade",
  parse: input => emptyInput.parse(input ?? {}),
  plan(_input, profile) {
    if (profile.layout !== "native-systemd") throw new Error("This update is for servers set up with systemd services.");
    if (!profile.updater) throw new Error("This server has no update command of its own.");
    requireNativeDb(profile);
    return {
      kind: "upgrade",
      title: `Update Honcho${profile.honchoVersion ? ` (now ${profile.honchoVersion})` : ""}`,
      steps: [
        BACKUP_STEP,
        { id: "update", title: "Run the server's own updater", detail: `${profile.updater.command}: it picks the newest stable release, keeps the previous one and its own database copy, and migrates. It can take a while.` },
        { id: "health", title: "Check the server", detail: "Each service is active and the API answers its health check." },
      ],
      backup: `A database dump in ${NATIVE_BACKUP_DIR} first. The updater also keeps the previous release and its own copy of the database.`,
      rollback: "If the updater fails, it puts the previous release and database back by itself, and the plugin shows what it reports. If the check afterwards fails, the plugin shows where the updater kept the previous release.",
      confirmText: null,
    };
  },
  async run(stepId, _input, ctx) {
    if (stepId === "backup") return nativeBackup(ctx);
    if (stepId === "update") {
      const { data } = await runLogged<{ ok: boolean; code: number; version: string }>(ctx, NATIVE_UPDATE_SCRIPT, [], 3 * 60 * MINUTE + 10 * MINUTE);
      if (!data?.ok) throw new Error(`The updater stopped${data ? ` (exit ${data.code})` : ""}. Its log is above.`);
      if (data.version) ctx.log(`Honcho is now ${data.version}.`);
      return;
    }
    if (stepId === "health") return healthCheck(ctx, appUnits(ctx.profile), 180);
    throw new Error(`Unknown step ${stepId}.`);
  },
  // The updater rolls itself back; this reads what it reports, and only says "rolled back" when the
  // previous version is what runs now.
  async rollback(_input, ctx, completed) {
    if (!completed.includes("backup")) { ctx.log("Nothing changed on the server."); return; }
    const { data } = await runLogged<UpdateReport>(ctx, NATIVE_UPDATE_REPORT_SCRIPT, [], 2 * MINUTE);
    const before = ctx.profile.honchoVersion;
    if (completed.includes("update")) {
      throw new Error(`The update finished but the check after it failed.${data?.rollbackRelease ? ` The previous release is kept at ${data.rollbackRelease};` : ""} putting it back is a manual step.`);
    }
    if (data && before && data.version === before) { ctx.log(`The server still runs ${before}: the updater put things back.`); return; }
    throw new Error(`The updater's state is ${data?.state || "unknown"}; the server runs ${data?.version || "an unknown version"}. Check it before trying again.`);
  },
};

export const OPS_HANDLERS: ChangeHandler<any>[] = [restartHandler, nativeBackupHandler, nativeUpgradeHandler];
