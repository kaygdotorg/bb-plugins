// Host ops for the models and rotate-keys changes (Q68, Q69). They run in the host worker
// on each machine where the plugin runs.
// - serverKeys.*: the provider keys the user entered through bb's secrets prompt live in one
//   dotenv file on that machine (~/.bb/secrets/honcho-server.env). Status returns names only;
//   read returns one value, which the server passes to the Honcho server over SSH stdin.
// - honchoConfig.*: replaces every key in that machine's ~/.honcho/config.json (top-level
//   apiKey and every hosts.*.apiKey) after a rotation, with a 0600 backup, written atomically.
//   Results carry counts, levels and workspaces only, never a key.
import { randomBytes } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { dotenvSecretValues } from "../redact.js";

export const PROVIDER_KEYS_FILE = [".bb", "secrets", "honcho-server.env"] as const;
/** The provider-key variables a user may enter for the server. */
export const PROVIDER_KEY_NAME = /^(?!AUTH_|DB_)[A-Z][A-Z0-9_]{0,100}_API_KEY$/;
const providerKeyName = z.string().regex(PROVIDER_KEY_NAME);
const workspaceName = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const jwt = z.string().regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/).max(4_000);
const backupName = z.string().regex(/^config\.json\.bak-\d{8}T\d{6}Z(?:-[0-9a-f]{6})?$/);

const level = z.enum(["admin", "workspace", "other", "unreadable"]);
export const serverHostContract = {
  "serverKeys.status": {
    experimental_description: "Which provider keys for the Honcho server were entered on this machine (names only).",
    experimental_retryable: true,
    input: z.object({ names: z.array(providerKeyName).max(20) }).strict(),
    output: z.object({ set: z.array(z.string()) }).strict(),
  },
  "serverKeys.read": {
    experimental_description: "The value of one provider key entered for the Honcho server, for the server change that writes it.",
    experimental_retryable: true,
    input: z.object({ name: providerKeyName }).strict(),
    output: z.object({ value: z.string().nullable() }).strict(),
  },
  "honchoConfig.inspect": {
    experimental_description: "What kind of key each entry of ~/.honcho/config.json holds (never the key).",
    experimental_retryable: true,
    input: z.object({}).strict(),
    output: z.object({ exists: z.boolean(), entries: z.array(z.object({ path: z.string(), level, workspace: z.string().nullable() }).strict()) }).strict(),
  },
  "honchoConfig.replaceKeys": {
    experimental_description: "Replace every admin and workspace key in ~/.honcho/config.json after a key rotation, keeping a 0600 backup.",
    experimental_retryable: false,
    input: z.object({ admin: jwt, workspaces: z.record(workspaceName, jwt) }).strict(),
    output: z.object({ backup: z.string().nullable(), replaced: z.number(), skipped: z.array(z.string()) }).strict(),
  },
  "honchoConfig.restore": {
    experimental_description: "Put back a ~/.honcho/config.json backup made by honchoConfig.replaceKeys.",
    experimental_retryable: false,
    input: z.object({ backup: backupName }).strict(),
    output: z.object({ ok: z.boolean() }).strict(),
  },
};

export interface ServerHostOptions { home?: string; now?: () => Date }

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);

/** Claims only (never verifies): what the key is for. */
export function keyKind(key: unknown): { level: z.infer<typeof level>; workspace: string | null } {
  if (typeof key !== "string") return { level: "unreadable", workspace: null };
  try {
    const c = JSON.parse(Buffer.from(key.split(".")[1] ?? "", "base64url").toString("utf8")) as Json;
    if (c.ad === true) return { level: "admin", workspace: null };
    const w = typeof c.w === "string" && c.w ? c.w : null;
    if (w && c.p === undefined && c.s === undefined && c.sc === undefined) return { level: "workspace", workspace: w };
    return { level: "other", workspace: w };
  } catch { return { level: "unreadable", workspace: null }; }
}

/** The apiKey entries a Honcho config holds: top level and hosts.<name>. */
function keyEntries(file: Json): Array<{ path: string; holder: Json }> {
  const out: Array<{ path: string; holder: Json }> = [];
  if (typeof file.apiKey === "string" && file.apiKey) out.push({ path: "apiKey", holder: file });
  if (isObject(file.hosts)) {
    for (const [name, host] of Object.entries(file.hosts)) {
      if (isObject(host) && typeof host.apiKey === "string" && host.apiKey) out.push({ path: `hosts.${name}.apiKey`, holder: host });
    }
  }
  return out;
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.tmp-${randomBytes(4).toString("hex")}`;
  const fh = await open(tmp, "wx", 0o600);
  try { await fh.writeFile(text, "utf8"); await fh.sync(); } finally { await fh.close(); }
  try { await rename(tmp, path); } catch (error) { await unlink(tmp).catch(() => undefined); throw error; }
}

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

export function serverHostHandlers(options: ServerHostOptions = {}) {
  const home = () => options.home ?? homedir();
  const keysFile = () => join(home(), ...PROVIDER_KEYS_FILE);
  const configFile = () => join(home(), ".honcho", "config.json");
  async function providerKeys(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const text = await readFile(keysFile(), "utf8").catch(() => "");
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
      if (!m) continue;
      const [value] = dotenvSecretValues(line);
      if (value) out.set(m[1], value); else out.delete(m[1]);
    }
    return out;
  }
  async function readConfig(): Promise<Json | null> {
    let text: string;
    try { text = await readFile(configFile(), "utf8"); } catch { return null; }
    try { const parsed = JSON.parse(text); return isObject(parsed) ? parsed : null; }
    catch { throw new Error("~/.honcho/config.json isn't valid JSON, so its keys were left alone."); }
  }
  return {
    "serverKeys.status": async ({ names }: { names: string[] }) => {
      const keys = await providerKeys();
      return { set: names.filter((n) => keys.has(n)) };
    },
    "serverKeys.read": async ({ name }: { name: string }) => ({ value: (await providerKeys()).get(name) ?? null }),
    "honchoConfig.inspect": async () => {
      const file = await readConfig();
      if (!file) return { exists: false, entries: [] };
      return { exists: true, entries: keyEntries(file).map(({ path, holder }) => ({ path, ...keyKind(holder.apiKey) })) };
    },
    "honchoConfig.replaceKeys": async ({ admin, workspaces }: { admin: string; workspaces: Record<string, string> }) => {
      const file = await readConfig();
      if (!file) return { backup: null, replaced: 0, skipped: [] };
      const skipped: string[] = [];
      let replaced = 0;
      for (const { path, holder } of keyEntries(file)) {
        const kind = keyKind(holder.apiKey);
        const next = kind.level === "admin" ? admin : kind.level === "workspace" && kind.workspace ? workspaces[kind.workspace] : undefined;
        if (next) { holder.apiKey = next; replaced++; } else skipped.push(path);
      }
      if (!replaced) return { backup: null, replaced, skipped };
      const name = `config.json.bak-${stamp(options.now?.() ?? new Date())}-${randomBytes(3).toString("hex")}`;
      const backup = join(home(), ".honcho", name);
      const original = await readFile(configFile());
      const fh = await open(backup, "wx", 0o600);
      try { await fh.writeFile(original); await fh.sync(); } finally { await fh.close(); }
      // The new file is 0600 (writeAtomic), like the backup: it holds keys.
      await writeAtomic(configFile(), `${JSON.stringify(file, null, 2)}\n`);
      return { backup: name, replaced, skipped };
    },
    "honchoConfig.restore": async ({ backup }: { backup: string }) => {
      if (!backupName.safeParse(backup).success) return { ok: false };
      const text = await readFile(join(home(), ".honcho", backup), "utf8").catch(() => null);
      if (text === null) return { ok: false };
      await writeAtomic(configFile(), text);
      return { ok: true };
    },
  };
}
