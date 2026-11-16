// Rotate all keys (Q69). Self-hosted Honcho can only revoke keys by changing AUTH_JWT_SECRET,
// so this sets a new one, restarts, signs new keys with it on the server, and installs them on
// bb (its shared key setting) and in ~/.honcho/config.json on every machine it can reach.
// New keys go only to ChangeContext.secretOutput and the install calls: never into a log line,
// the plan, an RPC result or an activity entry. Rollback puts the old secret back, so the old
// keys work again, and restores what the install changed.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { lastJson } from "./ssh.js";
import type { ChangeContext, ChangeHandler, ServerProfile } from "./types.js";
import { ROTATE_SECRET_SCRIPT } from "./scripts/models.js";
import { backupEnv, restartServices, restoreEnv, restartUnits, waitFor, type WaitOptions } from "./models.js";
import { keyKind } from "./host-ops.js";

/** Where the wiring's secretOutput keeps the new keys on bb's machine (0600), for the user to copy. */
export const NEW_KEYS_FILE = "~/.bb/secrets/honcho-new-keys.env";

export interface MachineConfigOps {
  /** Machines where the plugin runs (connected bb hosts), with a name for the list of unreachable ones. */
  machines(): Promise<Array<{ id: string; name: string }>>;
  inspect(hostId: string): Promise<{ exists: boolean; entries: Array<{ path: string; level: string; workspace: string | null }> }>;
  replaceKeys(hostId: string, keys: { admin: string; workspaces: Record<string, string> }): Promise<{ backup: string | null; replaced: number; skipped: string[] }>;
  restore(hostId: string, backup: string): Promise<{ ok: boolean }>;
}

export interface RotateKeysDeps {
  hosts: MachineConfigOps;
  /** bb's shared key setting (the key bb itself uses). get never leaves the server; set tests then saves. */
  bbKey: { get(): Promise<string | null>; set(key: string | null, options?: { test?: boolean }): Promise<void> };
  /** The workspace the plugin uses (config.workspace). */
  workspace(): Promise<string>;
  /** Asks the server with this key. true: accepted, false: refused (401/403), throws when unreachable. */
  keyWorks(key: string, signal: AbortSignal): Promise<boolean>;
  /** The key bb used before the rotation (setting or ~/.honcho/config.json), to check it stopped working. */
  currentKey(): Promise<string | null>;
  /** How long to wait for the API after the restart. */
  wait?: WaitOptions;
}

export const rotateKeysInputSchema = z.object({
  runId: z.string().regex(/^[a-f0-9-]{36}$/).default(() => randomUUID()),
}).strict();
export type RotateKeysInput = z.infer<typeof rotateKeysInputSchema>;

interface RunState {
  backup: string | null;
  oldKey: string | null;
  oldSetting: string | null;
  settingChanged: boolean;
  workspaces: Set<string>;
  machines: Array<{ id: string; name: string }>;
  unreachable: string[];
  keys: { admin: string; workspaces: Record<string, string> } | null;
  installed: Array<{ id: string; backup: string }>;
}

const STEPS = {
  machines: "machines", backup: "backup", secret: "new-secret", restart: "restart", verify: "verify", bb: "install-bb", others: "install-machines",
} as const;

function managed(profile: ServerProfile): { envFile: string; layout: "native-systemd" | "podman" } {
  if (profile.layout !== "native-systemd" && profile.layout !== "podman") throw new Error("bb doesn't run this server, so it can't rotate its keys.");
  if (!profile.envFile) throw new Error("The server's settings file wasn't found.");
  return { envFile: profile.envFile, layout: profile.layout };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function createRotateKeysHandler(deps: RotateKeysDeps): ChangeHandler<RotateKeysInput> {
  const runs = new Map<string, RunState>();
  const state = (input: RotateKeysInput): RunState => {
    let s = runs.get(input.runId);
    if (!s) { s = { backup: null, oldKey: null, oldSetting: null, settingChanged: false, workspaces: new Set(), machines: [], unreachable: [], keys: null, installed: [] }; runs.set(input.runId, s); }
    return s;
  };
  const keyFor = (keys: NonNullable<RunState["keys"]>, old: string | null): string | null => {
    const kind = keyKind(old);
    if (kind.level === "admin") return keys.admin;
    if (kind.level === "workspace" && kind.workspace) return keys.workspaces[kind.workspace] ?? null;
    return null;
  };

  return {
    kind: "rotate-keys",
    parse(input) {
      const result = rotateKeysInputSchema.safeParse(input ?? {});
      if (!result.success) throw new Error("That request isn't valid.");
      return result.data;
    },
    plan(_input, profile) {
      const { envFile } = managed(profile);
      const units = restartUnits(profile);
      return {
        kind: "rotate-keys",
        title: "Rotate all keys",
        steps: [
          { id: STEPS.machines, title: "Find the machines that use a key", detail: "Every connected machine where bb runs. Nothing is changed yet." },
          { id: STEPS.backup, title: "Save a copy of the server's settings file", detail: envFile },
          { id: STEPS.secret, title: "Set a new signing secret and create new keys", detail: "A new admin key and a key for each workspace in use, made on the server." },
          { id: STEPS.restart, title: "Restart the API and the processor", detail: units.join(", ") },
          { id: STEPS.verify, title: "Check the new key works and the old one doesn't", detail: `The new keys are saved in ${NEW_KEYS_FILE} on bb's machine, readable only by you. bb never shows them.` },
          { id: STEPS.bb, title: "Give bb the new key" },
          { id: STEPS.others, title: "Put the new keys in ~/.honcho/config.json on each machine", detail: "Each file is copied first, readable only by you. Machines bb can't reach are listed at the end." },
        ],
        backup: `A copy of ${envFile} on the server, and of ~/.honcho/config.json on each machine before it changes.`,
        rollback: "If anything fails, the old signing secret is put back and the server restarts, so the old keys work again; bb's key and every changed config file go back too.",
        confirmText: profile.hostname,
      };
    },
    async run(stepId, input, ctx) {
      const { envFile, layout } = managed(ctx.profile);
      const s = state(input);
      switch (stepId) {
        case STEPS.machines: {
          s.oldKey = await deps.currentKey();
          s.oldSetting = await deps.bbKey.get();
          s.workspaces.add(await deps.workspace());
          for (const key of [s.oldKey, s.oldSetting]) { const k = keyKind(key); if (k.level === "workspace" && k.workspace) s.workspaces.add(k.workspace); }
          s.machines = await deps.hosts.machines();
          for (const m of s.machines) {
            try {
              const found = await deps.hosts.inspect(m.id);
              for (const e of found.entries) if (e.level === "workspace" && e.workspace) s.workspaces.add(e.workspace);
            } catch { s.unreachable.push(m.name); }
          }
          ctx.log(`${plural(s.machines.length, "machine")} found${s.unreachable.length ? `; can't reach ${s.unreachable.join(", ")}` : ""}. Workspaces: ${[...s.workspaces].join(", ")}.`);
          return;
        }
        case STEPS.backup: s.backup = await backupEnv(ctx, envFile); return;
        case STEPS.secret: {
          const result = await ctx.runner(ctx.target, ROTATE_SECRET_SCRIPT, { args: [envFile, ...[...s.workspaces].filter((w) => /^[A-Za-z0-9_-]{1,200}$/.test(w))], timeoutMs: 60_000, signal: ctx.signal });
          // The result line holds the new keys: never put the output in the log or an error.
          let parsed: { ok: boolean; error?: string; admin?: string; workspaces?: Record<string, string> };
          try { parsed = lastJson(result); } catch { throw new Error(`Setting the new secret didn't report back (exit ${result.code}).`); }
          if (!parsed.ok) throw new Error(parsed.error === "auth-off" ? "This server doesn't check keys (AUTH_USE_AUTH is off), so there is nothing to rotate." : "The new secret couldn't be set.");
          if (!parsed.admin || !parsed.workspaces) throw new Error("The server didn't return the new keys.");
          s.keys = { admin: parsed.admin, workspaces: parsed.workspaces };
          ctx.log(`New signing secret set. Created an admin key and ${plural(Object.keys(parsed.workspaces).length, "workspace key")}.`);
          return;
        }
        case STEPS.restart: await restartServices(ctx, layout); return;
        case STEPS.verify: {
          if (!s.keys) throw new Error("The new keys are missing.");
          const keys = s.keys;
          if (!(await waitFor(() => deps.keyWorks(keys.admin, ctx.signal), ctx.signal, deps.wait))) throw new Error("The server didn't accept the new key.");
          ctx.log("The new key works.");
          if (s.oldKey) {
            if (await deps.keyWorks(s.oldKey, ctx.signal)) throw new Error("The old key still works, so the new secret didn't take.");
            ctx.log("The old key is refused.");
          }
          ctx.secretOutput?.("admin-key", s.keys.admin);
          for (const [w, key] of Object.entries(s.keys.workspaces)) ctx.secretOutput?.(`workspace-key:${w}`, key);
          return;
        }
        case STEPS.bb: {
          if (!s.keys) throw new Error("The new keys are missing.");
          if (!s.oldSetting) { ctx.log("bb reads its key from ~/.honcho/config.json; the next step changes it."); return; }
          const next = keyFor(s.keys, s.oldSetting);
          if (!next) { ctx.log("bb's key is a narrower key. Make a new one in Settings › Server and key."); return; }
          await deps.bbKey.set(next, { test: true });
          s.settingChanged = true;
          ctx.log("bb uses the new key.");
          return;
        }
        case STEPS.others: {
          if (!s.keys) throw new Error("The new keys are missing.");
          const failed: string[] = [...s.unreachable];
          let changed = 0;
          for (const m of s.machines) {
            if (s.unreachable.includes(m.name)) continue;
            try {
              const r = await deps.hosts.replaceKeys(m.id, s.keys);
              if (r.backup) { s.installed.push({ id: m.id, backup: r.backup }); changed++; }
              if (r.skipped.length) ctx.log(`${m.name}: left ${r.skipped.join(", ")} (a narrower key; make a new one for it).`);
            } catch { failed.push(m.name); }
          }
          ctx.log(`Updated ~/.honcho/config.json on ${plural(changed, "machine")}.`);
          if (failed.length) ctx.log(`Couldn't reach ${failed.join(", ")}. Their old keys no longer work: replace the key there by hand with the new one.`);
          runs.delete(input.runId);
          return;
        }
        default: throw new Error(`Unknown step ${stepId}.`);
      }
    },
    async rollback(input, ctx) {
      const { envFile, layout } = managed(ctx.profile);
      const s = runs.get(input.runId);
      runs.delete(input.runId);
      if (!s) return;
      for (const m of s.installed.reverse()) {
        try { const r = await deps.hosts.restore(m.id, m.backup); if (!r.ok) throw new Error(); }
        catch { ctx.log(`Couldn't put back ~/.honcho/config.json on ${s.machines.find((x) => x.id === m.id)?.name ?? m.id}; its copy is ${m.backup}.`); }
      }
      if (s.settingChanged) {
        try { await deps.bbKey.set(s.oldSetting, { test: false }); ctx.log("bb uses its old key again."); }
        catch { ctx.log("Couldn't put bb's old key back. Replace it in Settings › Server and key."); }
      }
      if (s.backup) await restoreEnv(ctx, envFile, s.backup, layout);
      s.keys = null;
    },
  };
}
