// Wiring for the models screen and the two key-handling changes (Q68, Q69): the RPC-facing
// service (server.models.*) and the `models` and `rotate-keys` ChangeHandlers, built on the
// plugin's host client, deps and settings. server.ts hands `profile` from the probe (ops slice)
// and registers the handlers with the change engine.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Deps } from "../contract.js";
import type { HostClient } from "../host-contract.js";
import { HonchoClient, HonchoError } from "../honcho-client.js";
import type { HonchoSettings } from "../settings.js";
import { createModelsHandler, providerKeyPrompt, readModels, type ModelsView } from "./models.js";
import { PROVIDER_KEY_NAME } from "./host-ops.js";
import { createRotateKeysHandler, type MachineConfigOps } from "./rotate-keys.js";
import type { Runner } from "./ssh.js";
import type { ChangeHandler, ServerProfile } from "./types.js";

export interface ServerModelsService {
  get(): Promise<ModelsView>;
  /** Opens bb's secrets form (in a new chat) for one provider key. Returns the chat it opened. */
  requestKey(name: string): Promise<{ threadId: string | null }>;
  /** Which of these provider keys the user has entered, on any connected machine. Names only. */
  keyStatus(names: string[]): Promise<{ set: string[] }>;
}

export interface ServerKeysWiring {
  bb: Pick<BbPluginApi, "sdk">;
  host: Pick<HostClient, "call">;
  deps: Pick<Deps, "config">;
  settings?: Pick<HonchoSettings, "get" | "experimental_set">;
  runner: Runner;
  /** The probed server; null before the first probe or when none is set up. */
  profile(): Promise<ServerProfile | null>;
  /** Swaps bb's key through the tested path (lib/keys.ts `replace`). */
  replaceKey(apiKey: string | null): Promise<unknown>;
  fetch?: typeof fetch;
}

const timeout = (ms: number) => AbortSignal.timeout(ms);

async function activeHosts(bb: ServerKeysWiring["bb"]): Promise<Array<{ id: string; name: string; connected: boolean }>> {
  const hosts = await bb.sdk.hosts.list();
  return hosts.filter((h) => h.lifecycle.phase === "active").map((h) => ({ id: h.id, name: h.name || h.id, connected: h.status === "connected" }));
}

export function createServerKeys(w: ServerKeysWiring): { models: ServerModelsService; handlers: ChangeHandler<any>[] } {
  const profile = async () => {
    const p = await w.profile();
    if (!p) throw new Error("bb doesn't know this server yet. Set it up in Settings › Server first.");
    return p;
  };

  // A key entered on one machine is read from that machine; the first connected machine that has it wins.
  async function findProviderKey(name: string, hostId?: string): Promise<string | null> {
    const ids = hostId ? [hostId] : (await activeHosts(w.bb)).filter((h) => h.connected).map((h) => h.id);
    for (const id of ids) {
      try {
        const { value } = await w.host.call("serverKeys.read", { name }, { hostId: id, signal: timeout(15_000) });
        if (value) return value;
      } catch { /* offline machine: try the next one */ }
    }
    return null;
  }

  const models: ServerModelsService = {
    async get() { return readModels(w.runner, await profile()); },
    async requestKey(name) {
      if (!PROVIDER_KEY_NAME.test(name)) throw new Error("That isn't a provider key name.");
      const hosts = (await activeHosts(w.bb)).filter((h) => h.connected);
      const host = hosts[0];
      if (!host) throw new Error("No machine is connected to show bb's secrets form on.");
      const projects = await w.bb.sdk.projects.list() as Array<{ id: string }>;
      const projectId = projects[0]?.id;
      if (!projectId) throw new Error("bb needs a project to open its secrets form in.");
      const thread = await w.bb.sdk.threads.spawn({
        projectId,
        environment: { type: "host", hostId: host.id, workspace: { type: "personal" } },
        title: `Enter ${name} for the memory server`,
        prompt: providerKeyPrompt(name, "The memory server's models need this provider key. bb writes it to the server and never shows it."),
      } as Parameters<typeof w.bb.sdk.threads.spawn>[0]);
      const threadId = (thread as { id?: string }).id ?? null;
      if (threadId) await w.bb.sdk.threads.open({ threadId, file: null }).catch(() => undefined);
      return { threadId };
    },
    async keyStatus(names) {
      const wanted = names.filter((n) => PROVIDER_KEY_NAME.test(n));
      const set = new Set<string>();
      for (const h of (await activeHosts(w.bb)).filter((x) => x.connected)) {
        try { for (const n of (await w.host.call("serverKeys.status", { names: wanted }, { hostId: h.id, signal: timeout(15_000) })).set) set.add(n); }
        catch { /* offline machine */ }
      }
      return { set: wanted.filter((n) => set.has(n)) };
    },
  };

  const keyWorks = async (apiKey: string, signal: AbortSignal): Promise<boolean> => {
    const { config } = await w.deps.config();
    try { await new HonchoClient({ ...config, apiKey, fetch: w.fetch }).probeKeyLevel(); return !signal.aborted; }
    catch (error) {
      if (error instanceof HonchoError && error.kind === "auth") return false;
      throw new Error("The server didn't answer.");
    }
  };

  const hosts: MachineConfigOps = {
    machines: async () => (await activeHosts(w.bb)).map(({ id, name }) => ({ id, name })),
    inspect: (hostId) => w.host.call("honchoConfig.inspect", {}, { hostId, signal: timeout(15_000) }),
    replaceKeys: (hostId, keys) => w.host.call("honchoConfig.replaceKeys", keys, { hostId, signal: timeout(30_000) }),
    restore: (hostId, backup) => w.host.call("honchoConfig.restore", { backup }, { hostId, signal: timeout(30_000) }),
  };

  const handlers: ChangeHandler<any>[] = [
    createModelsHandler({
      readProviderKey: findProviderKey,
      health: async (signal) => {
        const { config } = await w.deps.config();
        return config.apiKey ? keyWorks(config.apiKey, signal).catch(() => false) : true;
      },
    }),
    createRotateKeysHandler({
      hosts,
      bbKey: {
        get: async () => (await w.settings?.get())?.apiKey?.trim() || null,
        set: async (key, options) => {
          if (options?.test === false || key === null) { await w.settings?.experimental_set({ apiKey: key }); return; }
          await w.replaceKey(key);
        },
      },
      workspace: async () => (await w.deps.config()).config.workspace,
      currentKey: async () => (await w.deps.config()).config.apiKey || null,
      keyWorks,
    }),
  ];
  return { models, handlers };
}

/** The env name a secret output is saved under: admin-key -> HONCHO_ADMIN_KEY, workspace-key:my-ws -> HONCHO_WORKSPACE_KEY_MY_WS. */
export function newKeyName(name: string): string {
  return `HONCHO_${name.replace(/:/g, "_").replace(/[^A-Za-z0-9_]/g, "_").toUpperCase()}`;
}

/**
 * The engine's secretOutput: saves each new key into ~/.bb/secrets/honcho-new-keys.env on bb's
 * machine (0600, written atomically), where bb's redaction also picks it up. Values never go
 * anywhere else; a failure to save is silent (the keys are installed regardless).
 */
export function newKeysFile(options: { home?: string } = {}): (name: string, value: string) => void {
  return (name, value) => {
    try {
      const dir = join(options.home ?? homedir(), ".bb", "secrets");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, "honcho-new-keys.env");
      const key = newKeyName(name);
      let lines: string[] = [];
      try { lines = readFileSync(file, "utf8").split("\n").filter((l) => l && !l.startsWith(`${key}=`)); } catch { /* new file */ }
      lines.push(`${key}=${value}`);
      const tmp = `${file}.tmp-${process.pid}`;
      const fd = openSync(tmp, "w", 0o600);
      try { writeSync(fd, `${lines.join("\n")}\n`); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, file);
    } catch { /* never surface the value through an error */ }
  };
}

/** Reads one value from ~/.bb/secrets/honcho-new-keys.env on bb's machine; null when it isn't there. Never logged. */
export function readNewKey(name: string, options: { home?: string } = {}): string | null {
  try {
    const text = readFileSync(join(options.home ?? homedir(), ".bb", "secrets", "honcho-new-keys.env"), "utf8");
    const line = text.split("\n").find((l) => l.startsWith(`${name}=`));
    const value = line?.slice(name.length + 1).trim();
    return value ? value : null;
  } catch { return null; }
}
