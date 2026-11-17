// The model behind each job on the Honcho server (Q68): read, and change as a planned change.
// Values come from the server's env file through MODELS_READ_SCRIPT, which prints only the
// allowlisted non-secret fields and, for keys, whether they are set. A provider key the user
// enters goes through bb's secrets prompt into a dotenv file on their machine, is read once by
// the `models` change, and reaches the server only over SSH stdin (Runner `input`).
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { lastJson, type Runner } from "./ssh.js";
import type { ChangeContext, ChangeHandler, ServerProfile } from "./types.js";
import {
  ENV_BACKUP_SCRIPT, ENV_RESTORE_SCRIPT, ENV_WRITE_SCRIPT, GLOBAL_FIELDS, KEY_REF_FIELD, MODEL_JOBS, MODELS_READ_SCRIPT,
  SERVICES_RESTART_SCRIPT, TRANSPORT_KEYS, keyRefNames, printableNames, type ModelJob,
} from "./scripts/models.js";
import { PROVIDER_KEY_NAME } from "./host-ops.js";

// ---------- view ----------

/** Honcho 3.6's built-in defaults (src/config.py), shown when the env file doesn't set a field. */
export const UPSTREAM_DEFAULTS = { text: { transport: "openai", model: "gpt-5.4-mini" }, embedding: { transport: "openai", model: "text-embedding-3-small" } } as const;

export interface ModelJobView {
  id: string; label: string; hint: string; kind: ModelJob["kind"];
  /** The env prefix the job's fields use, e.g. DERIVER_MODEL_CONFIG__ (null when it has no model of its own). */
  prefix: string | null;
  sharesWith: string | null;
  transport: string | null; model: string | null; baseUrl: string | null;
  temperature: string | null; maxOutputTokens: string | null; thinkingEffort: string | null;
  fallbackModel: string | null;
  /** true when neither transport nor model is set, so Honcho's defaults apply. */
  usesDefault: boolean;
  /** The variable that holds this job's provider key and whether it is set. The value is never read. */
  key: { variable: string | null; set: boolean };
  /** Other non-secret variables shown with the job (e.g. DERIVER_ENABLED), by name. */
  extra: Record<string, string | null>;
  /** Allowlisted fields whose value looked like a secret, so it was withheld. */
  hidden: string[];
}
export interface ModelsView {
  target: string; layout: ServerProfile["layout"]; envFile: string;
  jobs: ModelJobView[];
  /** Provider keys in the env file: name and whether set, never the value. */
  providerKeys: Array<{ name: string; set: boolean }>;
  baseUrls: Record<string, string | null>;
  authOn: boolean;
  readAt: string;
}

interface ReadResult {
  ok: boolean; error?: string;
  values?: Record<string, string>; hidden?: string[];
  secrets?: Record<string, boolean>;
  keyRefs?: Record<string, { ref: string | null; refSet: boolean }>;
  authOn?: boolean;
}

const READ_ERRORS: Record<string, string> = {
  missing: "The server's settings file wasn't found.",
  unreadable: "The server's settings file couldn't be read.",
  "no-python": "The server has no python3, which reading its settings needs.",
};

function managedProfile(profile: ServerProfile): { envFile: string; layout: "native-systemd" | "podman" } {
  if (profile.layout !== "native-systemd" && profile.layout !== "podman") throw new Error("bb doesn't run this server, so its models can't be changed here.");
  if (!profile.envFile) throw new Error("The server's settings file wasn't found.");
  return { envFile: profile.envFile, layout: profile.layout };
}

/** Builds the view from the read script's output. Pure; exported for tests. */
export function modelsView(profile: ServerProfile, result: ReadResult, now = new Date()): ModelsView {
  const { envFile } = managedProfile(profile);
  if (!result.ok) throw new Error(READ_ERRORS[result.error ?? ""] ?? "The server's model settings couldn't be read.");
  const values = result.values ?? {};
  const secrets = result.secrets ?? {};
  const refs = result.keyRefs ?? {};
  const value = (name: string) => values[name] ?? null;
  const jobs = MODEL_JOBS.map((job): ModelJobView => {
    const p = job.prefix;
    const extra = Object.fromEntries((job.extra ?? []).map((n) => [n, value(n)]));
    if (!p) {
      return { id: job.id, label: job.label, hint: job.hint, kind: job.kind, prefix: null, sharesWith: job.sharesWith ?? null, transport: null, model: null, baseUrl: null, temperature: null, maxOutputTokens: null, thinkingEffort: null, fallbackModel: null, usesDefault: false, key: { variable: null, set: false }, extra, hidden: [] };
    }
    const defaults = job.kind === "embedding" ? UPSTREAM_DEFAULTS.embedding : UPSTREAM_DEFAULTS.text;
    const transport = value(p + "TRANSPORT");
    const model = value(p + "MODEL");
    const ref = refs[p + KEY_REF_FIELD];
    const effectiveTransport = transport ?? defaults.transport;
    const variable = ref?.ref ?? TRANSPORT_KEYS[effectiveTransport] ?? null;
    const set = ref?.ref ? ref.refSet : variable ? secrets[variable] === true : false;
    return {
      id: job.id, label: job.label, hint: job.hint, kind: job.kind, prefix: p, sharesWith: null,
      transport: transport ?? defaults.transport, model: model ?? defaults.model,
      baseUrl: value(p + "OVERRIDES__BASE_URL") ?? value(`LLM_${effectiveTransport.toUpperCase()}_BASE_URL`),
      temperature: value(p + "TEMPERATURE"),
      // Dialectic levels keep their cap next to MODEL_CONFIG (DIALECTIC_LEVELS__<level>__MAX_OUTPUT_TOKENS).
      maxOutputTokens: value(p + "MAX_OUTPUT_TOKENS") ?? value(p.replace(/MODEL_CONFIG__$/, "MAX_OUTPUT_TOKENS")),
      thinkingEffort: value(p + "THINKING_EFFORT"),
      fallbackModel: value(p + "FALLBACK__MODEL"),
      usesDefault: transport === null && model === null,
      key: { variable, set },
      extra,
      hidden: (result.hidden ?? []).filter((n) => n.startsWith(p)),
    };
  });
  const providerKeys = Object.entries(secrets).filter(([n]) => PROVIDER_KEY_NAME.test(n)).map(([name, set]) => ({ name, set })).sort((a, b) => a.name.localeCompare(b.name));
  return {
    target: profile.target, layout: profile.layout, envFile, jobs, providerKeys,
    baseUrls: Object.fromEntries(GLOBAL_FIELDS.map((n) => [n, value(n)])),
    authOn: result.authOn === true, readAt: now.toISOString(),
  };
}

export async function readModels(runner: Runner, profile: ServerProfile, signal?: AbortSignal): Promise<ModelsView> {
  const { envFile } = managedProfile(profile);
  const result = await runner(profile.target, MODELS_READ_SCRIPT, { args: [envFile], timeoutMs: 30_000, signal });
  let parsed: ReadResult;
  try { parsed = lastJson<ReadResult>(result); } catch { throw new Error("The server's model settings couldn't be read."); }
  return modelsView(profile, parsed);
}

export { MODEL_PRESETS, presetChanges, type ModelPreset } from "./model-presets.js";

// ---------- the change ----------

const PRINTABLE = new Set(printableNames());
const KEY_REFS = new Set(keyRefNames());
/** Values written to the env file: plain tokens and URLs (systemd and podman read them the same way, unquoted). */
const VALUE = /^[A-Za-z0-9._:/@+=,~[\]-]{1,300}$/;
/** A provider key: printable, no spaces, quotes, backslashes or #, so both env-file readers agree on it. */
const KEY_VALUE = /^[\x21\x24-\x26\x28-\x5b\x5d-\x7e]{8,4096}$/;

const changeName = z.string().refine((n) => PRINTABLE.has(n) || KEY_REFS.has(n), { message: "not a model setting" });
export const modelsInputSchema = z.object({
  set: z.record(changeName, z.string()).default({}),
  unset: z.array(changeName).max(200).default([]),
  /** Provider keys to copy from bb's secrets prompt into the server's env file, by name only. */
  keys: z.array(z.object({ name: z.string().regex(PROVIDER_KEY_NAME), hostId: z.string().min(1).max(200).optional() }).strict()).max(5).default([]),
  /** Set once at plan time; ties the steps of one run together. */
  runId: z.string().regex(/^[a-f0-9-]{36}$/).default(() => randomUUID()),
}).strict().superRefine((input, ctx) => {
  for (const [name, value] of Object.entries(input.set)) {
    const ok = KEY_REFS.has(name) ? PROVIDER_KEY_NAME.test(value) : VALUE.test(value);
    if (!ok) ctx.addIssue({ code: "custom", path: ["set", name], message: KEY_REFS.has(name) ? "Use the name of a key, like LLM_OPENAI_API_KEY." : "Use letters, digits and . _ - : / only." });
  }
  for (const name of input.unset) if (name in input.set) ctx.addIssue({ code: "custom", path: ["unset"], message: `${name} is both set and cleared.` });
  if (!Object.keys(input.set).length && !input.unset.length && !input.keys.length) ctx.addIssue({ code: "custom", path: [], message: "Nothing to change." });
});
export type ModelsInput = z.infer<typeof modelsInputSchema>;

export interface ModelsHandlerDeps {
  /**
   * Reads a provider key the user entered through bb's secrets prompt (serverKeys.read on the
   * machine they entered it on). Falls back to ChangeContext.secret. Never logged.
   */
  readProviderKey?(name: string, hostId: string | undefined): Promise<string | null>;
  /** After the restart: does the API answer? Defaults to the restart's own unit check. */
  health?(signal: AbortSignal): Promise<boolean>;
  /** How long to wait for the API after a restart (it starts listening after its unit is active). */
  wait?: WaitOptions;
}

export interface WaitOptions { tries: number; delayMs: number }
export const DEFAULT_WAIT: WaitOptions = { tries: 45, delayMs: 2_000 };
/** Asks `check` until it says true; a throw (not listening yet) counts as not yet. False after the last try. */
export async function waitFor(check: () => Promise<boolean>, signal: AbortSignal, wait: WaitOptions = DEFAULT_WAIT): Promise<boolean> {
  for (let i = 0; i < wait.tries; i++) {
    if (signal.aborted) return false;
    try { if (await check()) return true; } catch { /* still starting */ }
    if (i < wait.tries - 1) await new Promise((r) => setTimeout(r, wait.delayMs));
  }
  return false;
}

/** The api and processor units of a profile, the ones a settings change restarts. */
export function restartUnits(profile: ServerProfile): string[] {
  if (!profile.services.some((s) => s.role === "api")) throw new Error("The server's API service wasn't found.");
  return [...new Set(profile.services.filter((s) => s.role === "api" || s.role === "deriver").map((s) => s.unit))];
}

interface RestartResult { ok: boolean; error?: string; states?: Record<string, string> }
/** Restarts the API and the processor and waits until both are active. Shared with rotate-keys. */
export async function restartServices(ctx: ChangeContext, layout: "native-systemd" | "podman"): Promise<void> {
  const units = restartUnits(ctx.profile);
  ctx.log(`Restarting ${units.join(", ")}.`);
  const result = await ctx.runner(ctx.target, SERVICES_RESTART_SCRIPT, { args: [layout, ...units], timeoutMs: 150_000, signal: ctx.signal });
  let parsed: RestartResult;
  try { parsed = lastJson<RestartResult>(result); } catch { throw new Error("The restart didn't report back."); }
  const states = Object.entries(parsed.states ?? {}).map(([u, s]) => `${u} ${s}`).join(", ");
  if (!parsed.ok) throw new Error(`The services didn't come back${states ? `: ${states}` : ""}.`);
  ctx.log(`Running again: ${states}.`);
}

interface OkResult { ok: boolean; error?: string; backup?: string; changed?: string[] }
const SCRIPT_ERRORS: Record<string, string> = {
  missing: "The server's settings file wasn't found.", copy: "The copy couldn't be written.", write: "The settings file couldn't be written.",
  "bad-input": "A value can't be written to the settings file.", "no-python": "The server has no python3, which editing its settings needs.",
  "not-a-backup": "That isn't one of bb's copies of the settings file.", "auth-off": "This server doesn't check keys (AUTH_USE_AUTH is off), so there is nothing to rotate.",
  unreadable: "The server's settings file couldn't be read.",
};
/** Runs a script and returns its result line; never puts the script's output in an error (it can hold values). */
export async function runOk(ctx: ChangeContext, script: string, args: string[], input?: string, what = "The server step"): Promise<OkResult> {
  const result = await ctx.runner(ctx.target, script, { args, input, timeoutMs: 60_000, signal: ctx.signal });
  let parsed: OkResult;
  try { parsed = lastJson<OkResult>(result); } catch { throw new Error(`${what} didn't report back (exit ${result.code}).`); }
  if (!parsed.ok) throw new Error(SCRIPT_ERRORS[parsed.error ?? ""] ?? `${what} failed.`);
  return parsed;
}

/** Backs up the env file next to itself (0600) and returns the copy's path. Shared with rotate-keys. */
export async function backupEnv(ctx: ChangeContext, envFile: string): Promise<string> {
  const { backup } = await runOk(ctx, ENV_BACKUP_SCRIPT, [envFile], undefined, "The backup");
  if (!backup) throw new Error("The backup didn't say where it went.");
  ctx.log(`Saved a copy at ${backup}.`);
  return backup;
}
/** Puts the env file copy back and restarts. Shared with rotate-keys. */
export async function restoreEnv(ctx: ChangeContext, envFile: string, backup: string, layout: "native-systemd" | "podman"): Promise<void> {
  await runOk(ctx, ENV_RESTORE_SCRIPT, [envFile, backup], undefined, "Putting the copy back");
  ctx.log(`Put back ${backup}.`);
  await restartServices(ctx, layout);
}

const STEPS = { backup: "backup", write: "write", restart: "restart", health: "health" } as const;

export function createModelsHandler(deps: ModelsHandlerDeps = {}): ChangeHandler<ModelsInput> {
  // One entry per run, keyed by the input's runId: the env file copy's path.
  const runs = new Map<string, { backup: string | null }>();
  const state = (input: ModelsInput) => { let s = runs.get(input.runId); if (!s) { s = { backup: null }; runs.set(input.runId, s); } return s; };
  return {
    kind: "models",
    parse(input) {
      const result = modelsInputSchema.safeParse(input);
      if (!result.success) throw new Error(result.error.issues[0]?.message ?? "Those model settings aren't valid.");
      return result.data;
    },
    plan(input, profile) {
      const { envFile } = managedProfile(profile);
      const units = restartUnits(profile);
      const names = [...Object.keys(input.set), ...input.unset].sort();
      const keyNames = input.keys.map((k) => k.name);
      const what = [
        names.length ? `Changes ${names.join(", ")}.` : null,
        input.unset.length ? `Clears ${input.unset.join(", ")}, so Honcho's default applies.` : null,
        keyNames.length ? `Sets the provider key ${keyNames.join(", ")} from what you entered in bb (the key itself isn't shown).` : null,
      ].filter(Boolean).join(" ");
      return {
        kind: "models",
        title: "Change the models",
        steps: [
          { id: STEPS.backup, title: "Save a copy of the server's settings file", detail: envFile },
          { id: STEPS.write, title: "Write the new model settings", detail: what },
          { id: STEPS.restart, title: "Restart the API and the processor", detail: units.join(", ") },
          { id: STEPS.health, title: "Check the server answers" },
        ],
        backup: `A copy of ${envFile}, kept next to it on the server, readable only by its owner.`,
        rollback: "If anything fails, the copy is put back and the API and the processor restart with the old models.",
        confirmText: null,
      };
    },
    async run(stepId, input, ctx) {
      const { envFile, layout } = managedProfile(ctx.profile);
      const s = state(input);
      if (stepId === STEPS.backup) { s.backup = await backupEnv(ctx, envFile); return; }
      if (stepId === STEPS.write) {
        const set: Record<string, string> = { ...input.set };
        for (const key of input.keys) {
          const value = deps.readProviderKey ? await deps.readProviderKey(key.name, key.hostId) : await ctx.secret(key.name);
          if (!value) throw new Error(`${key.name} hasn't been entered in bb yet. Use "Enter key" first.`);
          if (!KEY_VALUE.test(value)) throw new Error(`${key.name} has characters the server's settings file can't hold (spaces, quotes, # or \\).`);
          set[key.name] = value;
        }
        const { changed } = await runOk(ctx, ENV_WRITE_SCRIPT, [envFile], JSON.stringify({ set, unset: input.unset }), "Writing the settings");
        ctx.log(`Changed ${(changed ?? []).join(", ")}.`);
        return;
      }
      if (stepId === STEPS.restart) { await restartServices(ctx, layout); return; }
      if (stepId === STEPS.health) {
        const health = deps.health;
        // On failure the run's state stays for rollback, which needs the copy's path.
        if (health && !(await waitFor(() => health(ctx.signal), ctx.signal, deps.wait))) throw new Error("The server didn't answer after the restart.");
        ctx.log("The server answers.");
        runs.delete(input.runId);
        return;
      }
      throw new Error(`Unknown step ${stepId}.`);
    },
    async rollback(input, ctx) {
      const { envFile, layout } = managedProfile(ctx.profile);
      const s = runs.get(input.runId);
      runs.delete(input.runId);
      if (!s?.backup) { ctx.log("Nothing was changed on the server."); return; }
      await restoreEnv(ctx, envFile, s.backup, layout);
    },
  };
}

// ---------- entering a provider key through bb's secrets prompt ----------

/** Where `bb secret request` writes the key on the user's machine; serverKeys.read reads it there. */
export const PROVIDER_KEYS_PATH = "$HOME/.bb/secrets/honcho-server.env";

/**
 * The agent prompt for the chat that opens bb's secrets form. bb only shows its secrets form
 * inside a chat (`bb secret request`), so "Enter key" starts one whose only task is that
 * command. The agent never sees the value.
 */
export function providerKeyPrompt(name: string, purpose: string): string {
  if (!PROVIDER_KEY_NAME.test(name)) throw new Error("Not a provider key name.");
  const safePurpose = purpose.replace(/["\\$`\n\r]/g, "").slice(0, 200);
  return [
    "Run exactly this one command, then reply only with whether it succeeded. Don't read, print or check the file afterwards.",
    "",
    "```bash",
    `mkdir -p "$HOME/.bb/secrets" && bb secret request ${name} --purpose "${safePurpose}" --describe ${name} "The key the Honcho memory server uses for its models" --write-env "${PROVIDER_KEYS_PATH}"`,
    "```",
  ].join("\n");
}
