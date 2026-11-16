import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { serverHostHandlers } from "../../lib/server/host-ops";
import { createRotateKeysHandler, type RotateKeysDeps } from "../../lib/server/rotate-keys";
import { ENV_BACKUP_SCRIPT, ENV_RESTORE_SCRIPT, ROTATE_SECRET_SCRIPT, SERVICES_RESTART_SCRIPT } from "../../lib/server/scripts/models";
import { runScript } from "../../lib/server/ssh";
import { context, fakeRunner, profile } from "./model-fakes";

// JWT-shaped test keys are built at runtime from synthetic claims (the secret scan reads this file).
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const key = (claims: Record<string, unknown>, tag: string) => `${b64({ alg: "HS256", typ: "JWT" })}.${b64(claims)}.${Buffer.from(tag).toString("base64url")}`;
const OLD_ADMIN = key({ t: "", ad: true }, "old-admin");
const OLD_WS = key({ t: "x", w: "hermes-test" }, "old-ws");
const OLD_PEER = key({ t: "x", w: "hermes-test", p: "someone" }, "old-peer");
const NEW_ADMIN = key({ t: "y", ad: true }, "new-admin");
const NEW_WS = key({ t: "y", w: "hermes-test" }, "new-ws");
const NEW_OTHER = key({ t: "y", w: "other" }, "new-other");
const ALL_NEW = [NEW_ADMIN, NEW_WS, NEW_OTHER];

function deps(over: Partial<RotateKeysDeps> = {}) {
  const calls: string[] = [];
  let setting: string | null = OLD_WS;
  const d: RotateKeysDeps = {
    hosts: {
      machines: async () => [{ id: "h1", name: "laptop" }, { id: "h2", name: "desktop" }],
      inspect: async (id) => { calls.push(`inspect:${id}`); if (id === "h2") throw new Error("offline"); return { exists: true, entries: [{ path: "apiKey", level: "workspace", workspace: "other" }] }; },
      replaceKeys: async (id) => { calls.push(`replace:${id}`); return { backup: "config.json.bak-20261116T000000Z-abcdef", replaced: 2, skipped: ["hosts.x.apiKey"] }; },
      restore: async (id, backup) => { calls.push(`restore:${id}:${backup}`); return { ok: true }; },
    },
    bbKey: { get: async () => setting, set: async (k, o) => { calls.push(`set:${o?.test === false ? "untested" : "tested"}`); setting = k; } },
    workspace: async () => "hermes-test",
    currentKey: async () => OLD_WS,
    keyWorks: async (k) => ALL_NEW.includes(k),
    ...over,
  };
  return { d, calls, setting: () => setting };
}

const answers = (script: string) => {
  if (script === ENV_BACKUP_SCRIPT) return '{"ok":true,"backup":"/etc/honcho/honcho.env.bak-20261116T000000Z"}';
  if (script === ROTATE_SECRET_SCRIPT) return JSON.stringify({ ok: true, admin: NEW_ADMIN, workspaces: { "hermes-test": NEW_WS, other: NEW_OTHER } });
  if (script === SERVICES_RESTART_SCRIPT) return '{"ok":true,"states":{"honcho-api.service":"active"}}';
  if (script === ENV_RESTORE_SCRIPT) return '{"ok":true}';
  throw new Error("unexpected script");
};

describe("rotate all keys", () => {
  it("asks for the server's name, and the plan holds no key", () => {
    const { d } = deps();
    const handler = createRotateKeysHandler(d);
    const plan = handler.plan(handler.parse({}), profile());
    expect(plan.confirmText).toBe("example-server");
    expect(plan.kind).toBe("rotate-keys");
    expect(plan.rollback).toMatch(/old keys work again/);
  });

  it("rotates, installs everywhere it can, lists the rest, and never logs a key", async () => {
    const { d, calls, setting } = deps();
    const handler = createRotateKeysHandler(d);
    const input = handler.parse({});
    const outputs: Array<[string, string]> = [];
    const { runner, calls: runs } = fakeRunner(answers);
    const ctx = context(runner, { secretOutput: (n, v) => outputs.push([n, v]) });
    for (const step of handler.plan(input, profile()).steps) await handler.run(step.id, input, ctx);
    expect(runs.find((c) => c.script === ROTATE_SECRET_SCRIPT)!.options.args).toEqual(["/etc/honcho/honcho.env", "hermes-test", "other"]);
    expect(setting()).toBe(NEW_WS);
    expect(calls).toContain("set:tested");
    expect(calls).toContain("replace:h1");
    expect(calls).not.toContain("replace:h2");
    expect(outputs.map(([n]) => n)).toEqual(["admin-key", "workspace-key:hermes-test", "workspace-key:other"]);
    const log = ctx.logs.join("\n");
    expect(log).toContain("Couldn't reach desktop");
    expect(log).toContain("The old key is refused");
    for (const k of [...ALL_NEW, OLD_WS, OLD_ADMIN]) expect(log).not.toContain(k);
    for (const r of runs) expect(JSON.stringify(r.options)).not.toMatch(/eyJ/);
  });

  it("fails and rolls back when the old key still works", async () => {
    const { d, calls } = deps({ keyWorks: async () => true });
    const handler = createRotateKeysHandler(d);
    const input = handler.parse({});
    const { runner, calls: runs } = fakeRunner(answers);
    const ctx = context(runner);
    const steps = handler.plan(input, profile()).steps.map((s) => s.id);
    const done: string[] = [];
    let failure: unknown;
    for (const step of steps) {
      try { await handler.run(step, input, ctx); done.unshift(step); } catch (e) { failure = e; break; }
    }
    expect(String(failure)).toMatch(/old key still works/);
    expect(String(failure)).not.toMatch(/eyJ/);
    await handler.rollback!(input, ctx, done);
    expect(runs.filter((c) => c.script === ENV_RESTORE_SCRIPT)).toHaveLength(1);
    expect(runs.filter((c) => c.script === SERVICES_RESTART_SCRIPT)).toHaveLength(2);
    expect(calls.some((c) => c.startsWith("set:"))).toBe(false);
  });

  it("rollback after bb got the new key puts its old key back and the old secret", async () => {
    const { d, calls, setting } = deps();
    const handler = createRotateKeysHandler(d);
    const input = handler.parse({});
    const { runner, calls: runs } = fakeRunner(answers);
    const ctx = context(runner);
    const steps = handler.plan(input, profile()).steps.map((s) => s.id).slice(0, -1);
    for (const step of steps) await handler.run(step, input, ctx);
    expect(setting()).toBe(NEW_WS);
    await handler.rollback!(input, ctx, [...steps].reverse());
    expect(setting()).toBe(OLD_WS);
    expect(calls).toContain("set:untested");
    expect(runs.filter((c) => c.script === ENV_RESTORE_SCRIPT)).toHaveLength(1);
    expect(ctx.logs.join("\n")).not.toMatch(/eyJ/);
  });

  it("refuses when the server doesn't check keys", async () => {
    const { d } = deps();
    const handler = createRotateKeysHandler(d);
    const input = handler.parse({});
    const { runner } = fakeRunner((s) => (s === ROTATE_SECRET_SCRIPT ? '{"ok":false,"error":"auth-off"}' : answers(s)));
    await expect(handler.run("new-secret", input, context(runner))).rejects.toThrow(/doesn't check keys/);
  });
});

describe("rotate script (local, temp env file)", () => {
  it("writes a new secret and signs keys Honcho accepts, without printing the secret", async () => {
    const dir = mkdtempSync(join(tmpdir(), "honcho-rotate-"));
    const file = join(dir, "honcho.env");
    const OLD_SECRET = ["old", "fake", "secret", "echo"].join("-");
    writeFileSync(file, `AUTH_USE_AUTH=true\nAUTH_JWT_SECRET=${OLD_SECRET}\nOTHER=1\n`);
    chmodSync(file, 0o600);
    const result = await runScript("local", ROTATE_SECRET_SCRIPT, { args: [file, "hermes-test"] });
    const out = JSON.parse(result.stdout.trim().split("\n").pop()!);
    const env = readFileSync(file, "utf8");
    const secret = env.match(/^AUTH_JWT_SECRET=([0-9a-f]{64})$/m)![1];
    expect(result.stdout).not.toContain(secret);
    expect(env).toContain("OTHER=1\n");
    expect(env).not.toContain(OLD_SECRET);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    for (const [token, claims] of [[out.admin, { ad: true }], [out.workspaces["hermes-test"], { w: "hermes-test" }]] as const) {
      const [h, p, s] = token.split(".");
      expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "HS256", typ: "JWT" });
      expect(JSON.parse(Buffer.from(p, "base64url").toString())).toMatchObject(claims);
      expect(createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url")).toBe(s);
    }
    writeFileSync(file, "AUTH_USE_AUTH=false\n");
    expect(JSON.parse((await runScript("local", ROTATE_SECRET_SCRIPT, { args: [file, "w"] })).stdout)).toEqual({ ok: false, error: "auth-off" });
  });
});

describe("host ops on a temp HOME", () => {
  const home = () => {
    const dir = mkdtempSync(join(tmpdir(), "honcho-home-"));
    mkdirSync(join(dir, ".honcho"));
    const config = { apiKey: OLD_WS, workspace: "hermes-test", hosts: { claude_code: { apiKey: OLD_ADMIN, workspace: "hermes-test" }, codex: { apiKey: OLD_PEER }, other: { workspace: "x" } } };
    writeFileSync(join(dir, ".honcho", "config.json"), JSON.stringify(config));
    return dir;
  };

  it("inspects without returning a key", async () => {
    const h = serverHostHandlers({ home: home() });
    const r = await h["honchoConfig.inspect"]();
    expect(r.entries).toEqual([
      { path: "apiKey", level: "workspace", workspace: "hermes-test" },
      { path: "hosts.claude_code.apiKey", level: "admin", workspace: null },
      { path: "hosts.codex.apiKey", level: "other", workspace: "hermes-test" },
    ]);
    expect(JSON.stringify(r)).not.toMatch(/eyJ/);
  });

  it("replaces the top-level and every hosts.*.apiKey, keeps a 0600 backup, and restores", async () => {
    const dir = home();
    const h = serverHostHandlers({ home: dir });
    const path = join(dir, ".honcho", "config.json");
    const before = readFileSync(path, "utf8");
    const r = await h["honchoConfig.replaceKeys"]({ admin: NEW_ADMIN, workspaces: { "hermes-test": NEW_WS } });
    expect(r.replaced).toBe(2);
    expect(r.skipped).toEqual(["hosts.codex.apiKey"]);
    expect(JSON.stringify(r)).not.toMatch(/eyJ/);
    const after = JSON.parse(readFileSync(path, "utf8"));
    expect(after.apiKey).toBe(NEW_WS);
    expect(after.hosts.claude_code.apiKey).toBe(NEW_ADMIN);
    expect(after.hosts.codex.apiKey).toBe(OLD_PEER);
    expect(after.hosts.other).toEqual({ workspace: "x" });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const backup = join(dir, ".honcho", r.backup!);
    expect(statSync(backup).mode & 0o777).toBe(0o600);
    expect(readFileSync(backup, "utf8")).toBe(before);
    expect(readdirSync(join(dir, ".honcho")).filter((n) => n.includes(".tmp-"))).toEqual([]);
    expect(await h["honchoConfig.restore"]({ backup: r.backup! })).toEqual({ ok: true });
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(await h["honchoConfig.restore"]({ backup: "../../etc/passwd" })).toEqual({ ok: false });
  });

  it("reports provider keys by name and reads one value", async () => {
    const dir = home();
    mkdirSync(join(dir, ".bb", "secrets"), { recursive: true });
    const value = ["fake", "provider", "value", "foxtrot"].join("-");
    writeFileSync(join(dir, ".bb", "secrets", "honcho-server.env"), `LLM_OPENAI_API_KEY='${value}'\nEMPTY_API_KEY=\n`);
    const h = serverHostHandlers({ home: dir });
    expect(await h["serverKeys.status"]({ names: ["LLM_OPENAI_API_KEY", "EMPTY_API_KEY", "OTHER_API_KEY"] })).toEqual({ set: ["LLM_OPENAI_API_KEY"] });
    expect(await h["serverKeys.read"]({ name: "LLM_OPENAI_API_KEY" })).toEqual({ value });
    expect(await serverHostHandlers({ home: join(dir, "nowhere") })["serverKeys.read"]({ name: "LLM_OPENAI_API_KEY" })).toEqual({ value: null });
  });
});
