// Planned changes for the plugin's podman layout (Q66, Q67): bootstrap a new
// server, upgrade it by swapping image tags, back it up and restore it, and
// migrate a native-systemd server into it. "upgrade" and "backup" share their
// kind with the native-systemd handlers (ops-handlers.ts); each plan() accepts
// only its own layout, so the engine picks the right one. The change engine (ops slice) shows
// each plan, takes the confirmation, runs the steps with a live log and calls
// rollback on failure; this file only exports the handlers.
import { z } from "zod";
import { lastJson, type RunOptions } from "./ssh.js";
import type { ChangeContext, ChangeHandler, ChangePlan, PlanStep, ServerProfile } from "./types.js";
import { PODMAN_DEFAULTS, PODMAN_IMAGES, layoutNames, layoutPayload, podmanLayout, validImage, type PodmanLayout } from "./podman.js";
import * as S from "./scripts/podman.js";

type Plan = Omit<ChangePlan, "id" | "createdAt" | "expiresAt">;
interface ScriptOut { ok: boolean; error?: string; [key: string]: unknown }

const MIN = 60_000;
const NAME = /^[A-Za-z0-9_-]{1,100}$/;
const UNIT = /^[A-Za-z0-9@._-]+\.(?:service|timer)$/;

const imagesSchema = z.object({
  honcho: z.string().optional(), postgres: z.string().optional(), cache: z.string().optional(), embeddings: z.string().optional(),
}).strict().optional();
const layoutSchema = {
  user: z.string().optional(),
  prefix: z.string().optional(),
  bindAddress: z.string().optional(),
  apiPort: z.number().int().optional(),
  images: imagesSchema,
  embeddingModel: z.string().optional(),
  embeddingDimensions: z.number().int().optional(),
};
const whoSchema = { user: z.string().optional(), prefix: z.string().optional() };

/**
 * Who and which: the podman user and name prefix every script starts with. What the page passes
 * wins; otherwise the probed server's own (root finds podman servers run by other users).
 */
function who(input: { user?: string; prefix?: string }, profile?: ServerProfile): [string, string] {
  const l = podmanLayout({ user: input.user ?? profile?.podman?.user ?? undefined, prefix: input.prefix ?? profile?.podman?.prefix ?? undefined });
  return [l.user, l.prefix];
}

/** Used when the default user is taken by something else (hd02 runs its native server as honcho). */
export const FALLBACK_USER = "honcho-pod";

/**
 * The user a new podman server runs as. A login that isn't root can only run it as itself. As root,
 * the default is honcho, then honcho-pod when honcho already exists and isn't one bb set up; a name
 * the page passes is refused when it belongs to something else. Pure: it reads the probe's accounts.
 */
export function podmanUser(requested: string | undefined, profile: ServerProfile): string {
  const login = profile.user ?? null;
  const where = profile.hostname || profile.target;
  const taken = (name: string) => (profile.accounts ?? []).some(a => a.name === name && a.exists && !a.ours);
  if (requested) {
    if (requested !== login && taken(requested)) {
      throw new Error(`The user ${requested} already exists on ${where} and bb didn't set it up, so bb won't run its server there. Pick another name, like ${taken(FALLBACK_USER) ? "honcho-bb" : FALLBACK_USER}.`);
    }
    return requested;
  }
  if (login && login !== "root") return login;
  for (const name of [PODMAN_DEFAULTS.user, FALLBACK_USER]) if (!taken(name)) return name;
  throw new Error(`The users ${PODMAN_DEFAULTS.user} and ${FALLBACK_USER} already exist on ${where} and bb didn't set them up. Type a new user name for the server, like honcho-bb.`);
}

/** A Honcho image from a tag (v3.6.1) or a full image name. */
export function honchoImage(tagOrImage: string): string {
  const image = /^v?\d[A-Za-z0-9._-]*$/.test(tagOrImage) ? `${PODMAN_IMAGES.honcho.replace(/:[^:/]+$/, "")}:${tagOrImage}` : tagOrImage;
  if (!validImage(image)) throw new Error("That Honcho version or image name isn't valid.");
  return image;
}

interface CallOptions { args?: string[]; input?: string; timeoutMs?: number; quiet?: boolean }
/**
 * Runs one fixed script with the user and prefix first. Progress lines go to the
 * step log; a {"ok":false} result becomes a plain-words Error. `quiet` (the key
 * step) logs nothing from the script and drops the raw output from any error.
 */
async function call<T extends ScriptOut>(ctx: ChangeContext, whoArgs: [string, string], script: string, options: CallOptions = {}): Promise<T> {
  const runOptions: RunOptions = { args: [...whoArgs, ...(options.args ?? [])], timeoutMs: options.timeoutMs ?? 2 * MIN, signal: ctx.signal };
  if (options.input !== undefined) runOptions.input = options.input;
  let out: T;
  try {
    const result = await ctx.runner(ctx.target, script, runOptions);
    out = lastJson<T>(result);
    if (!options.quiet) {
      const lines = result.stdout.trim().split("\n").slice(0, -1).filter(Boolean);
      for (const line of lines) ctx.log(line);
    }
  } catch (error) {
    if (options.quiet) throw new Error("The server script failed.");
    throw error instanceof Error ? error : new Error(String(error));
  }
  if (!out.ok) throw new Error(typeof out.error === "string" ? out.error : "The server script failed.");
  return out;
}

function requireLayout(profile: ServerProfile, layout: ServerProfile["layout"], text: string): void {
  if (profile.layout !== layout) throw new Error(text);
}

const step = (id: string, title: string, detail?: string): PlanStep => detail ? { id, title, detail } : { id, title };

// ---- bootstrap -------------------------------------------------------------

const bootstrapSchema = z.object({ ...layoutSchema, workspace: z.string().regex(NAME).default("hermes") }).strict();
export type BootstrapInput = z.infer<typeof bootstrapSchema>;

function bootstrapLayout(input: BootstrapInput, profile?: ServerProfile): PodmanLayout {
  return podmanLayout({ ...input, user: profile ? podmanUser(input.user, profile) : input.user, images: input.images });
}

export const bootstrapHandler: ChangeHandler<BootstrapInput> = {
  kind: "bootstrap",
  parse(input) {
    const parsed = bootstrapSchema.parse(input ?? {});
    bootstrapLayout(parsed);
    return parsed;
  },
  plan(input, profile) {
    if (profile.layout !== "none") throw new Error("This server already runs Honcho. Set up a new one on another machine, or move this one to podman instead.");
    const l = bootstrapLayout(input, profile);
    const n = layoutNames(l.prefix);
    const where = profile.target === "local" ? "this machine" : profile.target;
    return {
      kind: "bootstrap",
      title: `Set up a Honcho server on ${where}`,
      steps: [
        step("check", "Check podman, systemd and lingering", `Podman 5 or newer with quadlets, systemd, curl, and port ${l.apiPort} free.`),
        step("user", `Get the user ${l.user} ready`, `Create it if it's missing (needs root) and turn on lingering so its services run without a login.`),
        step("files", "Write the service files", `Quadlets for the database, cache, embedding model, API and processor in ~${l.user}/.config/containers/systemd, all named ${l.prefix}*.`),
        step("secrets", "Make the server's secrets", "A database password and the key-signing secret are made on the server and written to a private env file. They never leave the server."),
        step("pull", "Download the images", Object.values(l.images).join(", ")),
        step("start", "Start the services", n.units.join(", ")),
        step("health", "Wait until it's healthy", `The API answers on ${l.bindAddress}:${l.apiPort} and the embedding model (${l.embeddingModel}) is loaded. The first start downloads the model.`),
        step("workspace", `Create the workspace ${input.workspace}`),
        step("key", "Make an admin key for bb", "Made on the server and handed to bb once. It isn't shown in this log."),
      ],
      backup: "Nothing needs saving: nothing is installed yet.",
      rollback: `If a step fails, bb stops the new services and removes the service files, containers, network, volumes and env files it made. The user ${l.user} stays.`,
      confirmText: null,
      facts: { target: profile.target, hostname: profile.hostname, user: l.user, prefix: l.prefix, bindAddress: l.bindAddress, apiPort: l.apiPort, workspace: input.workspace },
    };
  },
  async run(stepId, input, ctx) {
    const l = bootstrapLayout(input, ctx.profile);
    const w: [string, string] = [l.user, l.prefix];
    switch (stepId) {
      case "check":
        // Fail before anything is installed rather than at the last step.
        if (!ctx.secretOutput) throw new Error(KEY_UNAVAILABLE);
        await call(ctx, w, S.CHECK_SCRIPT, { args: [l.bindAddress, String(l.apiPort)] });
        return;
      case "user": await call(ctx, w, S.USER_SCRIPT, { timeoutMs: 2 * MIN }); return;
      case "files": await call(ctx, w, S.WRITE_SCRIPT, { input: layoutPayload(l, true) }); return;
      case "secrets": await call(ctx, w, S.FRESH_ENV_SCRIPT); return;
      case "pull": await call(ctx, w, S.PULL_SCRIPT, { args: [...new Set(Object.values(l.images))], timeoutMs: 45 * MIN }); return;
      case "start": await call(ctx, w, S.UNITS_SCRIPT, { args: ["start", "db", "cache", "embeddings", "api", "deriver"], timeoutMs: 15 * MIN }); return;
      case "health": await call(ctx, w, S.HEALTH_SCRIPT, { args: ["1200", "with-embeddings"], timeoutMs: 21 * MIN }); return;
      case "workspace": await call(ctx, w, S.WORKSPACE_SCRIPT, { args: [input.workspace], timeoutMs: 2 * MIN }); return;
      case "key": await mintKey(ctx, w); return;
      default: throw new Error(`Unknown step ${stepId}.`);
    }
  },
  async rollback(input, ctx, completed) {
    // From the user step on, the files step may have written part of the layout (check made sure none was there).
    if (!completed.includes("user")) return;
    const l = bootstrapLayout(input, ctx.profile);
    await call(ctx, [l.user, l.prefix], S.UNINSTALL_SCRIPT, { args: ["data"], timeoutMs: 5 * MIN });
  },
};

/** The name bootstrap hands its admin key out under (saved as HONCHO_NEW_SERVER_ADMIN_KEY). */
export const NEW_SERVER_KEY = "new-server-admin-key";
const KEY_UNAVAILABLE = "bb can't receive the new server's admin key here, so it won't set the server up.";
/** The admin key goes to ctx.secretOutput only: never to the log, the run or an error. */
async function mintKey(ctx: ChangeContext, w: [string, string]): Promise<void> {
  if (!ctx.secretOutput) throw new Error(KEY_UNAVAILABLE);
  const out = await call<ScriptOut & { key?: string }>(ctx, w, S.KEY_SCRIPT, { quiet: true });
  if (typeof out.key !== "string" || !out.key) throw new Error("The server didn't return an admin key.");
  ctx.secretOutput(NEW_SERVER_KEY, out.key);
  ctx.log("Made an admin key and handed it to bb.");
}

// ---- upgrade (podman) ------------------------------------------------------

const upgradeSchema = z.object({
  ...whoSchema,
  /** A Honcho tag (v3.6.1) or a full image name; defaults to the version this plugin pins. Same as now re-downloads it. */
  honcho: z.string().default(PODMAN_IMAGES.honcho),
  cache: z.string().optional(),
  embeddings: z.string().optional(),
}).strict();
export type UpgradeInput = z.infer<typeof upgradeSchema>;

function upgradeImages(input: UpgradeInput): Array<["honcho" | "cache" | "embeddings", string]> {
  const images: Array<["honcho" | "cache" | "embeddings", string]> = [["honcho", honchoImage(input.honcho)]];
  for (const role of ["cache", "embeddings"] as const) {
    const image = input[role];
    if (image === undefined) continue;
    if (!validImage(image)) throw new Error(`The ${role} image name isn't valid.`);
    images.push([role, image]);
  }
  return images;
}

export const upgradePodmanHandler: ChangeHandler<UpgradeInput> = {
  kind: "upgrade",
  parse(input) {
    const parsed = upgradeSchema.parse(input ?? {});
    who(parsed); upgradeImages(parsed);
    return parsed;
  },
  plan(input, profile) {
    requireLayout(profile, "podman", "This server isn't in bb's podman layout. Its own upgrade runs from the server page, or move it to podman first.");
    const [user, prefix] = who(input, profile);
    const images = upgradeImages(input);
    const to = images.map(([, image]) => image).join(", ");
    return {
      kind: "upgrade",
      title: `Upgrade Honcho to ${images[0]![1].split(":").pop()}`,
      steps: [
        step("backup", "Back up first", `Dump the database to ${prefix}pre-upgrade-<time>.dump and keep the current service files and env file.`),
        step("pull", "Download the new images", to),
        step("swap", "Switch the services to the new images"),
        step("restart", "Restart the services", "The API applies any database changes the new version needs when it starts."),
        step("health", "Check that it's healthy"),
      ],
      backup: `A database dump, plus copies of the current service files and env file (kept in ~${user}/.config/honcho/${prefix}previous).`,
      rollback: "If the health check fails, bb puts the previous versions back and restarts. If the old version still doesn't start, it restores the database from the dump taken first.",
      confirmText: null,
    };
  },
  async run(stepId, input, ctx) {
    const w = who(input, ctx.profile);
    switch (stepId) {
      case "backup":
        await call(ctx, w, S.DUMP_SCRIPT, { args: ["pre-upgrade"], timeoutMs: 30 * MIN });
        await call(ctx, w, S.SAVE_PREVIOUS_SCRIPT);
        return;
      case "pull": await call(ctx, w, S.PULL_SCRIPT, { args: [...new Set(upgradeImages(input).map(([, i]) => i))], timeoutMs: 45 * MIN }); return;
      case "swap": for (const [role, image] of upgradeImages(input)) await call(ctx, w, S.SWAP_IMAGE_SCRIPT, { args: [role, image] }); return;
      case "restart": await call(ctx, w, S.UNITS_SCRIPT, { args: ["restart", ...restartRoles(input)], timeoutMs: 15 * MIN }); return;
      case "health": await call(ctx, w, S.HEALTH_SCRIPT, { args: ["600", "with-embeddings"], timeoutMs: 11 * MIN }); return;
      default: throw new Error(`Unknown step ${stepId}.`);
    }
  },
  async rollback(input, ctx, completed) {
    if (!completed.includes("swap")) return;
    const w = who(input, ctx.profile);
    await call(ctx, w, S.RESTORE_PREVIOUS_SCRIPT);
    await call(ctx, w, S.UNITS_SCRIPT, { args: ["restart", ...restartRoles(input)], timeoutMs: 15 * MIN });
    try {
      await call(ctx, w, S.HEALTH_SCRIPT, { args: ["300", "with-embeddings"], timeoutMs: 6 * MIN });
    } catch {
      ctx.log("The previous version didn't start on the upgraded database, so bb is restoring the dump taken before the upgrade.");
      await restoreDatabase(ctx, w, "latest:pre-upgrade");
    }
  },
};

function restartRoles(input: UpgradeInput): string[] {
  const roles = new Set(["api", "deriver"]);
  if (input.cache) roles.add("cache");
  if (input.embeddings) roles.add("embeddings");
  // Dependencies first.
  return ["db", "cache", "embeddings", "api", "deriver"].filter(r => roles.has(r));
}

async function restoreDatabase(ctx: ChangeContext, w: [string, string], backup: string): Promise<void> {
  await call(ctx, w, S.UNITS_SCRIPT, { args: ["stop", "deriver", "api"], timeoutMs: 5 * MIN });
  await call(ctx, w, S.RESTORE_SCRIPT, { args: [backup], timeoutMs: 60 * MIN });
  await call(ctx, w, S.UNITS_SCRIPT, { args: ["start", "api", "deriver"], timeoutMs: 15 * MIN });
  await call(ctx, w, S.HEALTH_SCRIPT, { args: ["300", "api-only"], timeoutMs: 6 * MIN });
}

// ---- backup and restore (podman) -----------------------------------------

const backupSchema = z.object({ ...whoSchema }).strict();
export type BackupInput = z.infer<typeof backupSchema>;

export const backupPodmanHandler: ChangeHandler<BackupInput> = {
  kind: "backup",
  parse(input) { const parsed = backupSchema.parse(input ?? {}); who(parsed); return parsed; },
  plan(input, profile) {
    requireLayout(profile, "podman", "This server isn't in bb's podman layout.");
    const [user, prefix] = who(input, profile);
    return {
      kind: "backup",
      title: "Back up the Honcho server",
      steps: [step("dump", "Save the database, service files and env file", `To ~${user}/.local/share/honcho/backups/${prefix}backup-<time>.dump, readable only by ${user}.`)],
      backup: "This is the backup. The services keep running while it's made.",
      rollback: "Nothing changes on the server, so there's nothing to undo. A failed backup leaves no partial file.",
      confirmText: null,
    };
  },
  async run(stepId, input, ctx) {
    if (stepId !== "dump") throw new Error(`Unknown step ${stepId}.`);
    await call(ctx, who(input, ctx.profile), S.DUMP_SCRIPT, { args: ["backup"], timeoutMs: 30 * MIN });
  },
};

const restoreSchema = z.object({ ...whoSchema, backup: z.string().regex(/^[A-Za-z0-9._-]+\.dump$/) }).strict();
export type RestoreInput = z.infer<typeof restoreSchema>;

export const restorePodmanHandler: ChangeHandler<RestoreInput> = {
  kind: "restore",
  parse(input) {
    const parsed = restoreSchema.parse(input);
    who(parsed);
    return parsed;
  },
  plan(input, profile) {
    requireLayout(profile, "podman", "Restoring a backup works on bb's podman layout only.");
    const [, prefix] = who(input, profile);
    if (!input.backup.startsWith(prefix)) throw new Error("That backup belongs to another server.");
    return {
      kind: "restore",
      title: `Restore the database from ${input.backup}`,
      steps: [
        step("safety", "Back up the current database first", `To ${prefix}pre-restore-<time>.dump.`),
        step("stop", "Stop the API and processor"),
        step("restore", `Replace the database with ${input.backup}`, "Everything saved after that backup is lost."),
        step("start", "Start the API and processor"),
        step("health", "Check that it's healthy"),
      ],
      backup: "The current database is dumped before anything is replaced.",
      rollback: "If a step fails, bb puts the current database back from that dump and starts the services again.",
      confirmText: input.backup,
    };
  },
  async run(stepId, input, ctx) {
    const w = who(input, ctx.profile);
    switch (stepId) {
      case "safety": await call(ctx, w, S.DUMP_SCRIPT, { args: ["pre-restore"], timeoutMs: 30 * MIN }); return;
      case "stop": await call(ctx, w, S.UNITS_SCRIPT, { args: ["stop", "deriver", "api"], timeoutMs: 5 * MIN }); return;
      case "restore": await call(ctx, w, S.RESTORE_SCRIPT, { args: [input.backup], timeoutMs: 60 * MIN }); return;
      case "start": await call(ctx, w, S.UNITS_SCRIPT, { args: ["start", "api", "deriver"], timeoutMs: 15 * MIN }); return;
      case "health": await call(ctx, w, S.HEALTH_SCRIPT, { args: ["300", "api-only"], timeoutMs: 6 * MIN }); return;
      default: throw new Error(`Unknown step ${stepId}.`);
    }
  },
  async rollback(input, ctx, completed) {
    // Once the services are stopped, a failed restore may have left the database incomplete: put the safety dump back.
    if (completed.includes("stop")) await restoreDatabase(ctx, who(input, ctx.profile), "latest:pre-restore");
  },
};

/** Lists a podman server's backups, newest first (for the restore picker). Read-only. */
export async function listPodmanBackups(runner: ChangeContext["runner"], target: string, input: { user?: string; prefix?: string } = {}, profile?: ServerProfile): Promise<Array<{ name: string; bytes: number; at: string }>> {
  const result = await runner(target, S.LIST_BACKUPS_SCRIPT, { args: who(input, profile), timeoutMs: 30_000 });
  const out = lastJson<ScriptOut & { backups?: Array<{ name: string; bytes: number; at: number }> }>(result);
  if (!out.ok) throw new Error(out.error ?? "Couldn't list the backups.");
  return (out.backups ?? []).map(b => ({ name: b.name, bytes: b.bytes, at: new Date(b.at * 1000).toISOString() }));
}

// ---- migrate (native-systemd -> podman) ------------------------------------

const migrateSchema = z.object({
  ...layoutSchema,
  /** The old API's port; the new API moves there at the end. */
  oldPort: z.number().int().min(1024).max(65535).default(8000),
  /** Where the new API listens until the switch. */
  tempPort: z.number().int().min(1024).max(65535).optional(),
  /** The old units' systemd manager. "user" exists for the throwaway test server only. */
  nativeScope: z.enum(["system", "user"]).default("system"),
}).strict();
export type MigrateInput = z.infer<typeof migrateSchema>;

function migrateLayout(input: MigrateInput, profile?: ServerProfile): PodmanLayout {
  const tempPort = input.tempPort ?? input.oldPort + 100;
  if (tempPort === input.oldPort) throw new Error("The temporary port must differ from the old one.");
  return podmanLayout({ ...input, user: profile ? podmanUser(input.user, profile) : input.user, apiPort: tempPort, images: input.images });
}

/** The old units the migration stops (writers) and turns off at the switch (everything it replaces, plus the updater). */
function nativeUnits(profile: ServerProfile) {
  const ofRole = (...roles: string[]) => profile.services.filter(s => roles.includes(s.role) && UNIT.test(s.unit)).map(s => s.unit);
  const writers = ofRole("api", "deriver").filter(u => u.endsWith(".service"));
  const replaced = ofRole("api", "deriver", "embeddings").filter(u => u.endsWith(".service"));
  const updater = ofRole("update").filter(u => u.endsWith(".timer"));
  const kept = profile.services.filter(s => !replaced.includes(s.unit) && !updater.includes(s.unit) && s.role !== "update").map(s => s.unit);
  return { writers, all: [...replaced, ...updater], replaced, updater, kept };
}

export const migrateHandler: ChangeHandler<MigrateInput> = {
  kind: "migrate",
  parse(input) {
    const parsed = migrateSchema.parse(input ?? {});
    migrateLayout(parsed);
    return parsed;
  },
  plan(input, profile) {
    requireLayout(profile, "native-systemd", "Only a server installed with systemd services (like hd02) can be moved to podman.");
    if (!profile.envFile) throw new Error("bb couldn't find the old server's env file.");
    const l = migrateLayout(input, profile);
    const units = nativeUnits(profile);
    if (!units.writers.length) throw new Error("bb couldn't find the old API service.");
    const name = profile.hostname || profile.target;
    return {
      kind: "migrate",
      title: `Move ${name} to podman`,
      steps: [
        step("check", "Check the old server and podman", `The old API answers on port ${input.oldPort}, its env file ${profile.envFile} is readable, port ${l.apiPort} is free, and podman is ready.`),
        step("stop-old", "Stop the old API and processor", `${units.writers.join(", ")}. Honcho is offline from here until the switch, so nothing is written while the database is copied.`),
        step("dump", "Save the old database", `To ~${l.user}/.local/share/honcho/backups/${l.prefix}migrate-<time>.dump. The old database isn't changed.`),
        step("user", `Get the user ${l.user} ready`, "Create it if it's missing and turn on lingering."),
        step("files", "Write the new service files", `Quadlets named ${l.prefix}* with the API on port ${l.apiPort} for now.`),
        step("env", "Copy the settings", `The server reads ${profile.envFile} and writes the new env file itself, secrets included; no value leaves the server. The database and cache settings point at the new containers, and settings that are file paths on the old machine are left out.`),
        step("pull", "Download the images", Object.values(l.images).join(", ")),
        step("start-db", "Start the new database and cache"),
        step("restore", "Load the old database into the new one"),
        step("start", "Start the new API, processor and embedding model"),
        step("health", `Check the new server on port ${l.apiPort}`),
        step("verify", "Compare the workspace and message counts", "The new database must match the old one exactly."),
        step("switch", "Switch over", `Turn off ${units.all.join(", ")} (they stay installed for rollback) and move the new API to port ${input.oldPort}.${units.kept.length ? ` ${units.kept.join(", ")} keep running.` : ""}`),
        step("final-health", `Check the new server on port ${input.oldPort}`),
      ],
      backup: `A dump of the old database. The old database, its env file and the old services are kept as they are; the old services are only stopped and turned off.`,
      rollback: `If a step fails, bb stops the new services, removes them and their data, and turns the old services back on as they were. The old database was never changed, and the dump is kept.`,
      confirmText: name,
      facts: { user: l.user, prefix: l.prefix, oldPort: input.oldPort },
    };
  },
  async run(stepId, input, ctx) {
    const l = migrateLayout(input, ctx.profile);
    const w: [string, string] = [l.user, l.prefix];
    const env = envFileOf(ctx.profile);
    const units = nativeUnits(ctx.profile);
    switch (stepId) {
      case "check":
        await call(ctx, w, S.NATIVE_CHECK_SCRIPT, { args: [env, input.nativeScope, String(input.oldPort), String(l.apiPort), l.embeddingModel, ...units.all] });
        return;
      case "stop-old": await call(ctx, w, S.NATIVE_UNITS_SCRIPT, { args: [input.nativeScope, "stop", ...units.all], timeoutMs: 5 * MIN }); return;
      case "dump": await call(ctx, w, S.NATIVE_DUMP_SCRIPT, { args: [env, l.images.postgres], timeoutMs: 60 * MIN }); return;
      case "user": await call(ctx, w, S.USER_SCRIPT); return;
      case "files": await call(ctx, w, S.WRITE_SCRIPT, { input: layoutPayload(l, false) }); return;
      case "env": await call(ctx, w, S.MIGRATE_ENV_SCRIPT, { args: [env] }); return;
      case "pull": await call(ctx, w, S.PULL_SCRIPT, { args: [...new Set(Object.values(l.images))], timeoutMs: 45 * MIN }); return;
      case "start-db": await call(ctx, w, S.UNITS_SCRIPT, { args: ["start", "db", "cache"], timeoutMs: 10 * MIN }); return;
      case "restore": await call(ctx, w, S.RESTORE_SCRIPT, { args: ["latest:migrate"], timeoutMs: 60 * MIN }); return;
      case "start": await call(ctx, w, S.UNITS_SCRIPT, { args: ["start", "embeddings", "api", "deriver"], timeoutMs: 15 * MIN }); return;
      case "health": await call(ctx, w, S.HEALTH_SCRIPT, { args: ["1200", "with-embeddings"], timeoutMs: 21 * MIN }); return;
      case "verify": await call(ctx, w, S.VERIFY_SCRIPT, { args: [env, l.images.postgres], timeoutMs: 5 * MIN }); return;
      case "switch":
        await call(ctx, w, S.NATIVE_UNITS_SCRIPT, { args: [input.nativeScope, "switch", ...units.all], timeoutMs: 5 * MIN });
        await call(ctx, w, S.SET_PORT_SCRIPT, { args: [String(input.oldPort)] });
        await call(ctx, w, S.UNITS_SCRIPT, { args: ["restart", "api", "deriver"], timeoutMs: 15 * MIN });
        return;
      case "final-health": await call(ctx, w, S.HEALTH_SCRIPT, { args: ["300", "with-embeddings"], timeoutMs: 6 * MIN }); return;
      default: throw new Error(`Unknown step ${stepId}.`);
    }
  },
  async rollback(input, ctx, completed) {
    const l = migrateLayout(input, ctx.profile);
    const w: [string, string] = [l.user, l.prefix];
    const units = nativeUnits(ctx.profile);
    if (completed.includes("user")) await call(ctx, w, S.UNINSTALL_SCRIPT, { args: ["data"], timeoutMs: 5 * MIN });
    if (completed.includes("stop-old")) await call(ctx, w, S.NATIVE_UNITS_SCRIPT, { args: [input.nativeScope, "restore", ...units.all], timeoutMs: 5 * MIN });
  },
};

function envFileOf(profile: ServerProfile): string {
  if (!profile.envFile) throw new Error("bb couldn't find the old server's env file.");
  return profile.envFile;
}

// ---- undo a move (podman -> the kept native-systemd services) --------------

const migrateRollbackSchema = z.object({
  ...whoSchema,
  /** The port the old API listens on; the new API took it over at the switch. */
  oldPort: z.number().int().min(1024).max(65535).optional(),
  nativeScope: z.enum(["system", "user"]).default("system"),
}).strict();
export type MigrateRollbackInput = z.infer<typeof migrateRollbackSchema>;

/**
 * Undoes a finished move: saves the new database, stops the podman services, turns the old
 * services back on as they were before the move, checks the old API, then removes the podman
 * services and their data (their dumps stay). The old services' state comes from the record the
 * move kept on the server, so this applies only while that record is there.
 */
export const migrateRollbackHandler: ChangeHandler<MigrateRollbackInput> = {
  kind: "migrate-rollback",
  parse(input) { const parsed = migrateRollbackSchema.parse(input ?? {}); who(parsed); return parsed; },
  plan(input, profile) {
    requireLayout(profile, "podman", "Only a server that bb moved to podman can be moved back.");
    if (!profile.podman?.nativeKept) throw new Error("bb has no record of the old services on this server, so it can't move it back.");
    const [user, prefix] = who(input, profile);
    const port = input.oldPort ?? profile.apiPort ?? 8000;
    const name = profile.hostname || profile.target;
    return {
      kind: "migrate-rollback",
      title: `Undo the move of ${name}`,
      steps: [
        step("dump", "Save the podman database", `To ~${user}/.local/share/honcho/backups/${prefix}backup-<time>.dump, so what was saved since the move isn't lost.`),
        step("stop-new", "Stop the podman services", `${prefix}api, ${prefix}deriver, ${prefix}embeddings, ${prefix}cache and ${prefix}db.`),
        step("start-old", "Turn the old services back on", "As they were before the move: the ones that ran start again, and the ones that started with the server do so again."),
        step("check-old", `Check the old server on port ${port}`),
        step("remove-new", "Remove the podman services", "Their service files, containers, volumes and env files. The database dumps stay."),
      ],
      backup: "A dump of the podman database, kept on the server. The old server goes back to the database it had before the move: memories saved since then are only in that dump.",
      rollback: "If the old server doesn't start, bb turns it off again and starts the podman services, so nothing is lost.",
      confirmText: name,
      facts: { user, prefix, oldPort: port },
    };
  },
  async run(stepId, input, ctx) {
    const w = who(input, ctx.profile);
    const port = input.oldPort ?? ctx.profile.apiPort ?? 8000;
    switch (stepId) {
      case "dump": await call(ctx, w, S.DUMP_SCRIPT, { args: ["backup"], timeoutMs: 30 * MIN }); return;
      case "stop-new": await call(ctx, w, S.UNITS_SCRIPT, { args: ["stop", "deriver", "api", "embeddings", "cache", "db"], timeoutMs: 5 * MIN }); return;
      case "start-old": await call(ctx, w, S.NATIVE_UNITS_SCRIPT, { args: [input.nativeScope, "restore"], timeoutMs: 5 * MIN }); return;
      case "check-old": await call(ctx, w, S.PORT_HEALTH_SCRIPT, { args: [String(port), "180"], timeoutMs: 4 * MIN }); return;
      case "remove-new":
        // The old server runs again by now: leftovers are tidied up later, never a reason to turn it off.
        try { await call(ctx, w, S.UNINSTALL_SCRIPT, { args: ["data"], timeoutMs: 5 * MIN }); }
        catch (error) { ctx.log(`The old server is running again, but bb couldn't remove all of the podman services: ${error instanceof Error ? error.message : String(error)}`); }
        return;
      default: throw new Error(`Unknown step ${stepId}.`);
    }
  },
  async rollback(input, ctx, completed) {
    if (!completed.includes("stop-new") || completed.includes("check-old")) return;
    const w = who(input, ctx.profile);
    await call(ctx, w, S.NATIVE_UNITS_SCRIPT, { args: [input.nativeScope, "switch"], timeoutMs: 5 * MIN });
    await call(ctx, w, S.UNITS_SCRIPT, { args: ["start", "db", "cache", "embeddings", "api", "deriver"], timeoutMs: 15 * MIN });
    await call(ctx, w, S.HEALTH_SCRIPT, { args: ["600", "with-embeddings"], timeoutMs: 11 * MIN });
  },
};

/** Every handler this slice adds; server wiring registers them with the change engine. */
export const podmanHandlers: ChangeHandler[] = [
  bootstrapHandler, upgradePodmanHandler, backupPodmanHandler, restorePodmanHandler, migrateHandler, migrateRollbackHandler,
] as ChangeHandler[];

export { PODMAN_DEFAULTS };
