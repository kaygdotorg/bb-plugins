// Opt-in live test of "Set up a new server" through the service layer (Q66, Q70): HONCHO_R6_LIVE_SETUP=1.
// Runs on bb's own machine (target "local") as the current user, in a throwaway rootless podman
// server: every name starts with honcho-r6test-ui-, the API is on 127.0.0.1:18080, and everything is
// deleted at the end. The minted keys go to a temporary new-keys file, never the real one, and are
// only checked as booleans.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runScript } from "../../lib/server/ssh";
import { HonchoClient } from "../../lib/honcho-client";
import { createServerService } from "../../lib/server/service";
import { podmanHandlers, NEW_SERVER_KEY } from "../../lib/server/podman-changes";
import { useNewServer } from "../../lib/server/adopt";
import { newKeyName, newKeysFile, readNewKey } from "../../lib/server/models-service";
import { UNINSTALL_SCRIPT } from "../../lib/server/scripts/podman";
import { fakeBb } from "./fakes";

const LIVE = process.env.HONCHO_R6_LIVE_SETUP === "1";
const USER = userInfo().username;
const PREFIX = "honcho-r6test-ui-";
const PORT = 18080;
const WS = "r6test";

const nnp = () => /NoNewPrivs:\s*1/.test(readFileSync("/proc/self/status", "utf8"));
function podman(args: string[]): string {
  const [cmd, argv] = nnp() ? ["systemd-run", ["--user", "--wait", "--pipe", "--quiet", "--collect", "podman", ...args]] : ["podman", args];
  return execFileSync(cmd as string, argv as string[], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
function leftovers(): string[] {
  const found: string[] = [];
  found.push(...podman(["ps", "-a", "--format", "{{.Names}}"]).split("\n").filter(n => n.startsWith(PREFIX)));
  found.push(...podman(["volume", "ls", "--format", "{{.Name}}"]).split("\n").filter(n => n.startsWith(PREFIX)));
  found.push(...podman(["network", "ls", "--format", "{{.Name}}"]).split("\n").filter(n => n.startsWith(PREFIX)));
  for (const dir of [join(homedir(), ".config/containers/systemd"), join(homedir(), ".config/honcho"), join(homedir(), ".local/share/honcho/backups")]) {
    if (existsSync(dir)) found.push(...readdirSync(dir).filter(n => n.startsWith(PREFIX)).map(n => `${dir}/${n}`));
  }
  return found;
}
const teardown = () => runScript("local", UNINSTALL_SCRIPT, { args: [USER, PREFIX, "all"], timeoutMs: 300_000 }).catch(() => null);

const keysHome = mkdtempSync(join(tmpdir(), "honcho-r6test-ui-keys-"));
beforeAll(async () => { if (LIVE) await teardown(); }, 600_000);
afterAll(async () => {
  rmSync(keysHome, { recursive: true, force: true });
  if (!LIVE) return;
  await teardown();
  expect(leftovers()).toEqual([]);
}, 600_000);

it.skipIf(!LIVE)("sets up a server on this computer from a plan, then switches bb to it with a working key", async () => {
  const { bb, store } = fakeBb();
  const save = newKeysFile({ home: keysHome });
  const values: Record<string, string | null> = { baseUrl: "http://127.0.0.1:1", workspace: "elsewhere", serverSsh: null, preset: null, apiKey: null };
  let config = { baseUrl: values.baseUrl!, workspace: values.workspace! };
  const service = createServerService(bb, {
    runner: runScript, settings: { serverSsh: async () => "" }, handlers: podmanHandlers, secretOutput: save,
    adopt: facts => useNewServer({
      settings: { get: async () => ({ ...values }), experimental_set: async v => { Object.assign(values, v); } },
      invalidate: () => { config = { baseUrl: values.baseUrl!, workspace: values.workspace! }; },
      readAdminKey: () => readNewKey(newKeyName(NEW_SERVER_KEY), { home: keysHome }),
      mintWorkspaceKey: async (baseUrl, adminKey, workspace) => (await new HonchoClient({ baseUrl, apiKey: adminKey, workspace }).createKey({ workspace })).key,
      saveKey: save,
      // As keys.replace does: test the key against the connection now in the settings, then save it.
      replaceKey: async key => { await new HonchoClient({ ...config, apiKey: key }).probeKeyLevel(); values.apiKey = key; },
    }, facts),
  });

  // The page passes no user: a login that isn't root runs the server as itself.
  const plan = await service.plan("bootstrap", { prefix: PREFIX, apiPort: PORT, workspace: WS, embeddingModel: "BAAI/bge-small-en-v1.5", embeddingDimensions: 384 }, "local");
  expect(plan.facts).toMatchObject({ target: "local", user: USER, prefix: PREFIX, apiPort: PORT });
  await service.confirm(plan.id);
  await service.idle();
  const run = await service.run(plan.id);
  expect({ status: run.status, error: run.error ?? null, steps: run.steps.map(s => `${s.stepId}:${s.status}`) }).toMatchObject({ status: "done", error: null });
  const admin = readNewKey(newKeyName(NEW_SERVER_KEY), { home: keysHome });
  expect(typeof admin === "string" && admin.length > 20).toBe(true);
  expect(JSON.stringify([...store.values()]).includes(admin!)).toBe(false);

  expect(await service.useNew(plan.id)).toEqual({ ok: true, baseUrl: `http://127.0.0.1:${PORT}`, workspace: WS, target: "local" });
  expect({ baseUrl: values.baseUrl, workspace: values.workspace, serverSsh: values.serverSsh, preset: values.preset }).toEqual({ baseUrl: `http://127.0.0.1:${PORT}`, workspace: WS, serverSsh: "local", preset: "self-hosted" });
  expect(typeof values.apiKey === "string" && values.apiKey !== admin).toBe(true);
  expect(readNewKey(newKeyName(`new-server-workspace-key:${WS}`), { home: keysHome }) === values.apiKey).toBe(true);

  // The installed key works for memory on the new server.
  const client = new HonchoClient({ baseUrl: values.baseUrl!, apiKey: values.apiKey!, workspace: WS });
  await client.getOrCreatePeer("alice");
  await client.getOrCreateSession("s1", { peers: { alice: {} } });
  await client.createMessages("s1", [{ content: "TESTER synthetic: set up from the page", peer_id: "alice" }]);
  expect((await client.listMessages("s1")).items).toHaveLength(1);

  // The probe now finds it as this user's podman server, with its prefix.
  const view = await createServerService(fakeBb().bb, { runner: runScript, settings: { serverSsh: async () => "local" }, handlers: [] }).get();
  expect(view.profile?.layout).toBe("podman");
  expect(view.profile?.podman).toMatchObject({ user: USER, prefix: PREFIX, nativeKept: false });
}, 2_400_000);
