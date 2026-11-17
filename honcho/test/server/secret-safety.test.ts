// Q68/Q69 privacy: no provider key, signing secret or minted key reaches a plan, a step log,
// an error, an RPC result or an activity entry. Fake runner and temp files only.
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ActivityEntry, RpcMethods } from "../../lib/contract";
import { registerRpc, type Services } from "../../lib/rpc-server";
import { createServerKeys } from "../../lib/server/models-service";
import { createRotateKeysHandler } from "../../lib/server/rotate-keys";
import { createChangeEngine } from "../../lib/server/changes";
import { newKeysFile } from "../../lib/server/models-service";
import { ENV_BACKUP_SCRIPT, ROTATE_SECRET_SCRIPT, SERVICES_RESTART_SCRIPT } from "../../lib/server/scripts/models";
import { readFileSync, statSync } from "node:fs";
import { runScript } from "../../lib/server/ssh";
import { context, fakeRunner, profile } from "./model-fakes";

const PROVIDER_VALUE = ["fake", "provider", "value", "golf"].join("-");
const SIGNING_VALUE = ["fake", "signing", "secret", "hotel"].join("-");
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const MINTED = `${b64({ alg: "HS256" })}.${b64({ t: "z", ad: true })}.${Buffer.from("minted").toString("base64url")}`;

function fakeBb() {
  const handlers: Record<string, (input: unknown) => unknown> = {};
  const bb = {
    rpc: { register: (_c: unknown, h: typeof handlers) => Object.assign(handlers, h) },
    storage: { kv: { get: async () => undefined, set: async () => undefined, delete: async () => undefined, list: async () => [] } },
    realtime: { publish: () => undefined },
    onDispose: () => undefined,
  } as unknown as BbPluginApi;
  const call = async <K extends keyof RpcMethods>(name: K, input: RpcMethods[K][0]): Promise<RpcMethods[K][1]> => handlers[name]!(input) as RpcMethods[K][1];
  return { bb, call };
}

function services(serverModels?: Services["serverModels"]): { services: Services; activity: ActivityEntry[] } {
  const activity: ActivityEntry[] = [];
  const deps = {
    isCloud: async () => false,
    config: async () => ({ config: { baseUrl: "https://honcho.example.org", apiKey: "", workspace: "hermes-test", peerName: "p" }, keys: [], warnings: [] }),
    client: async () => ({}),
    activity: { list: () => activity, record: (e: ActivityEntry) => activity.push(e), subscribe: () => () => undefined },
  };
  return { services: { deps, capture: {}, recall: {}, harness: {}, backfill: {}, serverModels } as unknown as Services, activity };
}

describe("server secrets never leave through the models RPC", () => {
  it("server.models.get carries names and set flags only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "honcho-safety-"));
    const envFile = join(dir, "honcho.env");
    writeFileSync(envFile, `AUTH_USE_AUTH=true\nAUTH_JWT_SECRET=${SIGNING_VALUE}\nLLM_OPENAI_API_KEY=${PROVIDER_VALUE}\nDERIVER_MODEL_CONFIG__OVERRIDES__API_KEY_ENV=${PROVIDER_VALUE}\nDERIVER_MODEL_CONFIG__OVERRIDES__BASE_URL=https://u:${PROVIDER_VALUE}@llm.example.test\n`);
    chmodSync(envFile, 0o600);
    const hostCalls: unknown[] = [];
    const wiring = createServerKeys({
      bb: { sdk: { hosts: { list: async () => [] } } } as never,
      host: { call: (async (...args: unknown[]) => { hostCalls.push(args); return { set: [] }; }) as never },
      deps: { config: async () => ({ config: { baseUrl: "https://honcho.example.org", apiKey: "", workspace: "hermes-test", peerName: "p" }, keys: [], warnings: [] }) },
      runner: runScript,
      profile: async () => profile({ target: "local", envFile }),
      replaceKey: async () => undefined,
    });
    const { bb, call } = fakeBb();
    const { services: s, activity } = services(wiring.models);
    registerRpc(bb, s);
    const view = await call("server.models.get", {});
    const json = JSON.stringify(view);
    expect(json).not.toContain(PROVIDER_VALUE);
    expect(json).not.toContain(SIGNING_VALUE);
    expect(view.providerKeys).toEqual([{ name: "LLM_OPENAI_API_KEY", set: true }]);
    expect(view.jobs[0]!.hidden).toEqual(["DERIVER_MODEL_CONFIG__OVERRIDES__BASE_URL"]);
    expect(await call("server.models.keyStatus", { names: ["LLM_OPENAI_API_KEY"] })).toEqual({ set: [] });
    expect(JSON.stringify(activity)).not.toContain(PROVIDER_VALUE);
  });

  it("refuses in plain words when server management isn't set up", async () => {
    const { bb, call } = fakeBb();
    registerRpc(bb, services().services);
    await expect(call("server.models.get", {})).rejects.toThrow("Server management isn't set up.");
    await expect(Promise.resolve().then(() => call("server.models.requestKey", { name: "rm -rf" } as never))).rejects.toThrow();
  });

  it("a rotate step whose output can't be parsed never echoes it", async () => {
    const handler = createRotateKeysHandler({
      hosts: { machines: async () => [], inspect: async () => ({ exists: false, entries: [] }), replaceKeys: async () => ({ backup: null, replaced: 0, skipped: [] }), restore: async () => ({ ok: true }) },
      bbKey: { get: async () => null, set: async () => undefined }, workspace: async () => "hermes-test", currentKey: async () => null, keyWorks: async () => true,
    });
    const input = handler.parse({});
    const { runner } = fakeRunner((script) => (script === ROTATE_SECRET_SCRIPT ? { code: 1, stdout: `partial ${MINTED}\n{"ok":true,"admin":"${MINTED}"` } : '{"ok":true}'));
    const ctx = context(runner);
    const error = await handler.run("new-secret", input, ctx).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain(MINTED);
    expect(JSON.stringify(error)).not.toContain(MINTED);
    expect((error as { result?: unknown }).result).toBeUndefined();
    expect(ctx.logs.join("\n")).not.toContain(MINTED);
  });
});

describe("rotate-keys through the change engine", () => {
  it("hands new keys only to secretOutput: never to the plan, run log, stored runs or the page", async () => {
    const NEW_WS = `${b64({ alg: "HS256" })}.${b64({ t: "n", w: "hermes-test" })}.${Buffer.from("new-ws").toString("base64url")}`;
    const OLD = `${b64({ alg: "HS256" })}.${b64({ t: "o", w: "hermes-test" })}.${Buffer.from("old-ws").toString("base64url")}`;
    const stored = new Map<string, unknown>();
    const home = mkdtempSync(join(tmpdir(), "honcho-newkeys-"));
    const sink = newKeysFile({ home });
    let setting: string | null = OLD;
    const handler = createRotateKeysHandler({
      hosts: { machines: async () => [], inspect: async () => ({ exists: false, entries: [] }), replaceKeys: async () => ({ backup: null, replaced: 0, skipped: [] }), restore: async () => ({ ok: true }) },
      bbKey: { get: async () => setting, set: async (k) => { setting = k; } }, workspace: async () => "hermes-test", currentKey: async () => OLD,
      keyWorks: async (k) => k !== OLD,
    });
    const { runner } = fakeRunner((script) => {
      if (script === ENV_BACKUP_SCRIPT) return '{"ok":true,"backup":"/etc/honcho/honcho.env.bak-20261116T000000Z"}';
      if (script === ROTATE_SECRET_SCRIPT) return JSON.stringify({ ok: true, admin: MINTED, workspaces: { "hermes-test": NEW_WS } });
      if (script === SERVICES_RESTART_SCRIPT) return '{"ok":true,"states":{"honcho-api.service":"active"}}';
      return '{"ok":true}';
    });
    const engine = createChangeEngine({
      kv: { get: async (k) => stored.get(k) as never, set: async (k, v) => { stored.set(k, JSON.parse(JSON.stringify(v))); } },
      runner, handlers: [handler], current: async () => ({ target: "root@example-server", profile: profile() }),
      publish: () => undefined, redact: (t) => t, secretOutput: sink,
    });
    const plan = await engine.plan("rotate-keys", {});
    await expect(engine.confirm(plan.id, "wrong-name")).rejects.toThrow();
    const started = await engine.confirm(plan.id, "example-server");
    await engine.idle();
    const run = await engine.run(plan.id);
    expect(run.status).toBe("done");
    expect(setting).toBe(NEW_WS);
    const everything = JSON.stringify([plan, started, run, await engine.history(), [...stored.values()]]);
    for (const k of [MINTED, NEW_WS, OLD]) expect(everything).not.toContain(k);
    const file = join(home, ".bb", "secrets", "honcho-new-keys.env");
    expect(readFileSync(file, "utf8")).toBe(`HONCHO_ADMIN_KEY=${MINTED}\nHONCHO_WORKSPACE_KEY_HERMES_TEST=${NEW_WS}\n`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    engine.stop();
  });
});
