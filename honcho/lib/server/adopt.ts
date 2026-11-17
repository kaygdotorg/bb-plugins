// Using a server bb just set up (Q66): point bb at its API, and install a key for it through the
// tested keys.replace path. The admin key bootstrap minted is read on bb's machine from the new-keys
// file (lib/server/models-service.ts newKeysFile), never through the page; bb installs a workspace
// key made with it, so the admin key stays only in that 0600 file. If the new server refuses the
// key, the old settings come back and nothing changes.
import type { UseNewResult } from "./types.js";

/** What a finished bootstrap plan records about the new server (ChangePlan.facts). Never secret. */
export interface NewServerFacts { target: string; hostname?: string; bindAddress: string; apiPort: number; workspace: string }

export function newServerFacts(facts: Record<string, string | number> | undefined): NewServerFacts | null {
  if (!facts) return null;
  const { target, hostname, bindAddress, apiPort, workspace } = facts;
  if (typeof target !== "string" || typeof bindAddress !== "string" || typeof apiPort !== "number" || typeof workspace !== "string") return null;
  return { target, hostname: typeof hostname === "string" ? hostname : undefined, bindAddress, apiPort, workspace };
}

const LOOPBACK = /^127\./;

/**
 * The address bb uses to reach the new API. On this computer it's the loopback; on another machine
 * the API must listen on an address this computer can reach. Throws a plain-words Error otherwise.
 */
export function apiAddress(facts: NewServerFacts): string {
  const { target, bindAddress, apiPort } = facts;
  if (target === "local") return `http://${bindAddress === "0.0.0.0" ? "127.0.0.1" : bindAddress}:${apiPort}`;
  const where = facts.hostname || target.replace(/^[^@]*@/, "");
  if (LOOPBACK.test(bindAddress)) {
    throw new Error(`The new server only answers on ${where} itself (${bindAddress}), so bb on this computer can't reach it. Set it up again with a listen address this computer can reach, or type an address that reaches it (an SSH tunnel, say) in Server address.`);
  }
  return `http://${bindAddress === "0.0.0.0" ? target.replace(/^[^@]*@/, "") : bindAddress}:${apiPort}`;
}

type Values = Partial<Record<"baseUrl" | "workspace" | "serverSsh" | "preset", unknown>>;
export interface AdoptDeps {
  settings: { get(): Promise<Values>; experimental_set(values: Record<string, string | null>): Promise<unknown> };
  /** Drops the cached config so the next read sees the new address. */
  invalidate(): void;
  /** The admin key the set-up saved on bb's machine; null when it isn't there. */
  readAdminKey(): string | null;
  /** Makes a workspace key on the new server with the admin key. Throws when the server doesn't answer or refuses. */
  mintWorkspaceKey(baseUrl: string, adminKey: string, workspace: string): Promise<string>;
  /** Keeps the workspace key next to the admin key, for the user. */
  saveKey?(name: string, value: string): void;
  /** keys.replace: tests the key against the connection now in the settings, then saves it. */
  replaceKey(key: string): Promise<unknown>;
}

const keep = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);

/** Switches bb to the new server. Every failure leaves the old settings as they were. */
export async function useNewServer(deps: AdoptDeps, facts: NewServerFacts): Promise<UseNewResult> {
  const baseUrl = apiAddress(facts);
  const admin = deps.readAdminKey();
  if (!admin) throw new Error("bb can't find the new server's key on this computer (~/.bb/secrets/honcho-new-keys.env). Nothing was changed.");
  let key: string;
  try { key = await deps.mintWorkspaceKey(baseUrl, admin, facts.workspace); }
  catch { throw new Error(`The new server didn't answer at ${baseUrl}, or refused its own key. Nothing was changed.`); }
  deps.saveKey?.(`new-server-workspace-key:${facts.workspace}`, key);

  const before = await deps.settings.get().catch(() => ({} as Values));
  const previous = { baseUrl: keep(before.baseUrl), workspace: keep(before.workspace), serverSsh: keep(before.serverSsh), preset: keep(before.preset) };
  await deps.settings.experimental_set({ baseUrl, workspace: facts.workspace, serverSsh: facts.target, preset: "self-hosted" });
  deps.invalidate();
  try { await deps.replaceKey(key); }
  catch {
    await deps.settings.experimental_set(previous).catch(() => undefined);
    deps.invalidate();
    throw new Error("The new server didn't accept the key bb made for it, so bb kept using your old server. Nothing was changed.");
  }
  return { ok: true, baseUrl, workspace: facts.workspace, target: facts.target };
}
