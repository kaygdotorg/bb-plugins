// Round 6 gaps: setting up a server from the page (a plan pinned to a named machine, then switching
// bb to it), the default podman user when honcho is taken (hd02), the probe finding podman servers
// run by another user, the backups list, and undoing a move. Fake runners only.
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunOptions, RunResult, Runner } from "../../lib/server/ssh";
import type { ChangeContext, ServerProfile } from "../../lib/server/types";
import { FALLBACK_USER, bootstrapHandler, migrateHandler, migrateRollbackHandler, podmanHandlers, podmanUser, upgradePodmanHandler } from "../../lib/server/podman-changes";
import { apiAddress, newServerFacts, useNewServer, type AdoptDeps } from "../../lib/server/adopt";
import { createServerService } from "../../lib/server/service";
import { parseProbe } from "../../lib/server/probe";
import { PROBE_SCRIPT } from "../../lib/server/scripts/probe";
import { NATIVE_LIST_BACKUPS_SCRIPT } from "../../lib/server/scripts/ops";
import { OPS_HANDLERS } from "../../lib/server/ops-handlers";
import { readNewKey, newKeyName, newKeysFile } from "../../lib/server/models-service";
import * as S from "../../lib/server/scripts/podman";
import { fakeBb, nativeProbeOutput, nativeProfile } from "./fakes";

const NAMES = new Map(Object.entries(S).map(([name, text]) => [text as string, name]));
NAMES.set(PROBE_SCRIPT, "PROBE_SCRIPT");
NAMES.set(NATIVE_LIST_BACKUPS_SCRIPT, "NATIVE_LIST_BACKUPS_SCRIPT");
// Assembled at runtime so the secret scan never sees a key-shaped literal.
const FAKE_ADMIN = ["synthetic", "admin", "for", "tests"].join("-");
const FAKE_WS_KEY = ["synthetic", "workspace", "for", "tests"].join("-");

interface Call { target: string; script: string; args: string[] }
function fakeRunner(replies: Record<string, (call: Call) => string> = {}) {
  const calls: Call[] = [];
  const runner: Runner = async (target, script, options: RunOptions = {}): Promise<RunResult> => {
    const call = { target, script: NAMES.get(script) ?? "UNKNOWN", args: options.args ?? [] };
    calls.push(call);
    return { code: 0, stdout: replies[call.script]?.(call) ?? 'progress\n{"ok":true}', stderr: "", timedOut: false };
  };
  return { runner, calls, names: () => calls.map(c => c.script) };
}

const base = (over: Partial<ServerProfile> = {}): ServerProfile => ({
  target: "root@box", layout: "none", hostname: "box", honchoVersion: null, envFile: null, envSet: [], services: [], updater: null,
  diskFreeBytes: null, probedAt: "2026-11-16T00:00:00Z", user: "root", ...over,
});
/** hd02's shape: root login, a native system user honcho that bb didn't make. */
const HD02 = nativeProfile({ target: "root@hd02", hostname: "hd02", user: "root", accounts: [{ name: "honcho", exists: true, ours: false }, { name: "honcho-pod", exists: false, ours: false }] });

function ctxFor(runner: Runner, profile: ServerProfile, logs: string[] = []): ChangeContext {
  return { runner, target: profile.target, profile, log: t => logs.push(t), signal: new AbortController().signal, secret: async () => null, secretOutput: () => undefined };
}

describe("the default podman user", () => {
  it("is honcho when it's free or bb's own, honcho-pod when honcho belongs to something else", () => {
    expect(podmanUser(undefined, base())).toBe("honcho");
    expect(podmanUser(undefined, base({ accounts: [{ name: "honcho", exists: true, ours: true }] }))).toBe("honcho");
    expect(podmanUser(undefined, HD02)).toBe(FALLBACK_USER);
    expect(FALLBACK_USER).toBe("honcho-pod");
  });

  it("refuses in plain words, with a suggestion, when both defaults are taken", () => {
    const both = base({ hostname: "hd02", accounts: [{ name: "honcho", exists: true, ours: false }, { name: "honcho-pod", exists: true, ours: false }] });
    expect(() => podmanUser(undefined, both)).toThrow("The users honcho and honcho-pod already exist on hd02 and bb didn't set them up. Type a new user name for the server, like honcho-bb.");
  });

  it("refuses a named user that belongs to something else, but allows the login itself", () => {
    expect(() => podmanUser("honcho", HD02)).toThrow(/The user honcho already exists on hd02 and bb didn't set it up.*like honcho-pod\./);
    expect(podmanUser("honcho-pod", HD02)).toBe("honcho-pod");
    expect(podmanUser("kayg", base({ user: "kayg", accounts: [] }))).toBe("kayg");
  });

  it("is the login itself when that isn't root (only root can run it as another user)", () => {
    expect(podmanUser(undefined, base({ user: "kayg", accounts: [{ name: "honcho", exists: false, ours: false }] }))).toBe("kayg");
  });

  it("flows into the bootstrap and migrate plans and their scripts", async () => {
    const none = base({ target: "root@hd03", hostname: "hd03", accounts: HD02.accounts });
    const plan = bootstrapHandler.plan(bootstrapHandler.parse({}), none);
    expect(plan.steps.find(s => s.id === "user")!.title).toBe("Get the user honcho-pod ready");
    expect(plan.facts).toMatchObject({ target: "root@hd03", user: "honcho-pod", prefix: "honcho-", bindAddress: "127.0.0.1", apiPort: 8000, workspace: "hermes" });
    const fake = fakeRunner();
    await bootstrapHandler.run("user", bootstrapHandler.parse({}), ctxFor(fake.runner, none));
    expect(fake.calls[0]!.args.slice(0, 2)).toEqual(["honcho-pod", "honcho-"]);

    const move = migrateHandler.plan(migrateHandler.parse({}), HD02);
    expect(move.steps.find(s => s.id === "user")!.title).toBe("Get the user honcho-pod ready");
    expect(move.facts).toMatchObject({ user: "honcho-pod" });
    expect(() => migrateHandler.plan(migrateHandler.parse({ user: "honcho" }), HD02)).toThrow(/bb didn't set it up/);
  });

  it("is checked again on the server before anything is installed", () => {
    // The guard is in the read-only check scripts, ahead of any change.
    for (const script of [S.CHECK_SCRIPT, S.NATIVE_CHECK_SCRIPT]) expect(script).toMatch(/notclash\n/);
    const prelude = S.CHECK_SCRIPT.slice(S.CHECK_SCRIPT.indexOf("ours() {"), S.CHECK_SCRIPT.indexOf("installed() {"));
    const run = (u: string, gecos: string) => execFileSync("bash", ["-c", `
      fail() { echo "FAIL $1"; exit 0; }
      getent() { printf '%s\\n' "$2:x:990:990:${gecos}:/nonexistent-r6:/sbin/nologin"; }
      ME=root; U=${u}
      ${prelude}
      notclash && echo ok`], { encoding: "utf8" }).trim();
    expect(run("honcho", "Honcho server")).toBe("FAIL The user honcho already exists on the server and bb didn't set it up, so bb won't run its server there. Pick another name, like honcho-pod.");
    expect(run("honcho", "Honcho server (managed by bb)")).toBe("ok");
    expect(run("root", "")).toBe("ok");
  });
});

describe("the probe finds podman servers run by another user", () => {
  it("parses the owner, prefix, the kept native services and the default users", () => {
    const out = [
      "account honcho|1|0", "account honcho-pod|1|1",
      "quadlet user|honcho-api|ghcr.io/plastic-labs/honcho:v3.6.1",
      "unit user|honcho-api.service|active|generated|@1794500000|/run/user/1001/systemd/generator/honcho-api.service",
      "podman-owner honcho-pod|honcho-", "native-kept 1",
      JSON.stringify({ hostname: "hd02", user: "root", layout: "podman", version: "v3.6.1", envFile: "/home/honcho-pod/.config/honcho/honcho-api.env", updater: "", updaterConfig: "", diskPath: "", diskFree: "", diskTotal: "", apiHttp: "200", port: "8000" }),
    ].join("\n");
    const p = parseProbe("root@hd02", { code: 0, stdout: out, stderr: "", timedOut: false });
    expect(p.layout).toBe("podman");
    expect(p.podman).toEqual({ user: "honcho-pod", prefix: "honcho-", nativeKept: true });
    expect(p.accounts).toEqual([{ name: "honcho", exists: true, ours: false }, { name: "honcho-pod", exists: true, ours: true }]);
    expect(p.services[0]).toMatchObject({ role: "api", unit: "honcho-api.service", scope: "user" });
    // A native server has no podman owner; its accounts still come through.
    const native = parseProbe("root@hd02", { code: 0, stdout: `account honcho|1|0\n${nativeProbeOutput()}`, stderr: "", timedOut: false });
    expect(native.podman).toBeNull();
    expect(native.accounts).toEqual([{ name: "honcho", exists: true, ours: false }]);
  });

  it("as root, reads another user's quadlets and user units through runuser, and changes nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "honcho-r6probe-"));
    try {
      const home = join(dir, "home", "honcho-pod");
      const qd = join(home, ".config", "containers", "systemd");
      mkdirSync(qd, { recursive: true });
      mkdirSync(join(home, ".config", "honcho"), { recursive: true });
      writeFileSync(join(qd, "honcho-api.container"), "[Container]\nImage=ghcr.io/plastic-labs/honcho:v3.6.1\nLabel=io.bb.honcho=1\nPublishPort=127.0.0.1:8011:8000\nEnvironmentFile=%h/.config/honcho/honcho-api.env\n");
      writeFileSync(join(qd, "honcho-deriver.container"), "[Container]\nImage=ghcr.io/plastic-labs/honcho:v3.6.1\nLabel=io.bb.honcho=1\n");
      writeFileSync(join(home, ".config", "honcho", "honcho-api.env"), "DB_CONNECTION_URI=synthetic-not-a-secret\nEMPTY=\n");
      writeFileSync(join(home, ".config", "honcho", "honcho-native-units.state"), "honcho-api.service enabled active\n");
      // The probe puts the system dirs first on PATH, so the stubs are shell functions defined ahead of it.
      const log = join(dir, "calls.log");
      const stubs = String.raw`
id() { case "$*" in "-u") echo 0;; "-un") echo root;; "-u honcho") echo 990;; "-u honcho-pod") echo 1001;; *) return 1;; esac; }
getent() {
  [ "$2" = honcho ] && { echo "honcho:x:990:990:Honcho native:/var/lib/honcho:/sbin/nologin"; return 0; }
  [ "$2" = honcho-pod ] && { echo "honcho-pod:x:1001:1001:Honcho server (managed by bb):HOME_POD:/sbin/nologin"; return 0; }
  [ -z "$2" ] && { echo "honcho-pod:x:1001:1001::HOME_POD:/sbin/nologin"; return 0; }
  return 2
}
runuser() { echo "runuser $*" >> LOG; while [ "$1" != "--" ]; do shift; done; shift; [ "$1" = env ] && shift; while case "$1" in *=*) true;; *) false;; esac; do shift; done; "$@"; }
systemctl() {
  echo "systemctl $*" >> LOG
  case "$*" in
    *--user*show*) printf 'Id=honcho-api.service
LoadState=loaded
ActiveState=active
UnitFileState=generated
ActiveEnterTimestamp=@1794500000
FragmentPath=/run/user/pod/systemd/generator/honcho-api.service

';;
    *show*honcho-api.service*) printf 'LoadState=not-found
';;
  esac
}
curl() { printf 200; }
podman() { echo "podman $*" >> LOG; }
hostname() { echo hd02; }
`.replaceAll("HOME_POD", home).replaceAll("LOG", log);
      const out = execFileSync("bash", ["-s"], { input: `${stubs}\n${PROBE_SCRIPT}`, env: { PATH: "/usr/bin:/bin", HOME: join(dir, "root-home") }, encoding: "utf8" });
      const p = parseProbe("root@hd02", { code: 0, stdout: out, stderr: "", timedOut: false });
      expect(p.layout).toBe("podman");
      expect(p.podman).toEqual({ user: "honcho-pod", prefix: "honcho-", nativeKept: true });
      expect(p.apiPort).toBe(8011);
      expect(p.envFile).toBe(join(home, ".config", "honcho", "honcho-api.env"));
      expect(p.envSet).toEqual(["DB_CONNECTION_URI"]);
      expect(out).not.toContain("synthetic-not-a-secret");
      expect(p.accounts).toEqual([{ name: "honcho", exists: true, ours: false }, { name: "honcho-pod", exists: true, ours: true }]);
      expect(p.services.find(s => s.unit === "honcho-api.service")).toMatchObject({ active: "active", scope: "user" });
      const calls = execFileSync("cat", [log], { encoding: "utf8" });
      expect(calls).toMatch(/runuser -u honcho-pod -- env HOME=\S+ XDG_RUNTIME_DIR=\/run\/user\/1001 \S+ systemctl --user show/);
      expect(calls).not.toMatch(/systemctl[^\n]*\b(start|stop|restart|enable|disable)\b/);
      expect(calls).not.toMatch(/podman (run|rm|stop|start|create|pull)/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("undo the move", () => {
  const moved = base({ target: "root@hd02", hostname: "hd02", layout: "podman", apiPort: 8000, podman: { user: "honcho-pod", prefix: "honcho-", nativeKept: true } });

  it("is offered only on a podman server that kept the old services", () => {
    const input = migrateRollbackHandler.parse({});
    expect(() => migrateRollbackHandler.plan(input, HD02)).toThrow(/Only a server that bb moved/);
    expect(() => migrateRollbackHandler.plan(input, { ...moved, podman: { ...moved.podman!, nativeKept: false } })).toThrow(/no record of the old services/);
    const plan = migrateRollbackHandler.plan(input, moved);
    expect(plan.title).toBe("Undo the move of hd02");
    expect(plan.confirmText).toBe("hd02");
    expect(plan.steps.map(s => s.id)).toEqual(["dump", "stop-new", "start-old", "check-old", "remove-new"]);
    for (const text of [plan.title, plan.backup!, plan.rollback!, ...plan.steps.map(s => `${s.title} ${s.detail ?? ""}`)]) {
      expect(text).not.toMatch(/\b(tokens?|peers?|conclusions?|scope|harness)\b/i);
    }
    expect(podmanHandlers.filter(h => h.kind === "migrate-rollback")).toEqual([migrateRollbackHandler]);
  });

  it("saves the podman database, puts the old services back from their record, checks them, then removes podman", async () => {
    const fake = fakeRunner();
    const input = migrateRollbackHandler.parse({});
    const ctx = ctxFor(fake.runner, moved);
    for (const s of migrateRollbackHandler.plan(input, moved).steps) await migrateRollbackHandler.run(s.id, input, ctx);
    expect(fake.calls.map(c => [c.script, ...c.args])).toEqual([
      ["DUMP_SCRIPT", "honcho-pod", "honcho-", "backup"],
      ["UNITS_SCRIPT", "honcho-pod", "honcho-", "stop", "deriver", "api", "embeddings", "cache", "db"],
      ["NATIVE_UNITS_SCRIPT", "honcho-pod", "honcho-", "system", "restore"],
      ["PORT_HEALTH_SCRIPT", "honcho-pod", "honcho-", "8000", "180"],
      ["UNINSTALL_SCRIPT", "honcho-pod", "honcho-", "data"],
    ]);
  });

  it("goes back to podman when the old server doesn't start, and never once the old one is checked", async () => {
    const fake = fakeRunner();
    const input = migrateRollbackHandler.parse({});
    await migrateRollbackHandler.rollback!(input, ctxFor(fake.runner, moved), ["start-old", "stop-new", "dump"]);
    expect(fake.calls.map(c => [c.script, ...c.args.slice(2)])).toEqual([
      ["NATIVE_UNITS_SCRIPT", "system", "switch"], ["UNITS_SCRIPT", "start", "db", "cache", "embeddings", "api", "deriver"], ["HEALTH_SCRIPT", "600", "with-embeddings"],
    ]);
    const none = fakeRunner();
    await migrateRollbackHandler.rollback!(input, ctxFor(none.runner, moved), ["check-old", "start-old", "stop-new", "dump"]);
    await migrateRollbackHandler.rollback!(input, ctxFor(none.runner, moved), ["dump"]);
    expect(none.calls).toEqual([]);
  });

  it("logs, but doesn't fail on, leftovers it couldn't remove", async () => {
    const fake = fakeRunner({ UNINSTALL_SCRIPT: () => '{"ok":false,"error":"Couldn\'t remove a volume."}' });
    const logs: string[] = [];
    await migrateRollbackHandler.run("remove-new", migrateRollbackHandler.parse({}), ctxFor(fake.runner, moved, logs));
    expect(logs.join("\n")).toMatch(/old server is running again.*Couldn't remove a volume/);
  });

  it("the record lets switch run without a unit list", () => {
    expect(S.NATIVE_UNITS_SCRIPT).toMatch(/if \[ "\$#" -eq 0 \]; then set -- \$\(awk/);
    expect(() => execFileSync("bash", ["-n"], { input: S.PORT_HEALTH_SCRIPT })).not.toThrow();
  });
});

describe("handlers use the probed podman owner", () => {
  it("upgrades the server where it is, without the page naming the user", async () => {
    const moved = base({ layout: "podman", podman: { user: "honcho-pod", prefix: "honcho-x-", nativeKept: false } });
    const fake = fakeRunner();
    const input = upgradePodmanHandler.parse({});
    expect(upgradePodmanHandler.plan(input, moved).backup).toContain("~honcho-pod/");
    await upgradePodmanHandler.run("swap", input, ctxFor(fake.runner, moved));
    expect(fake.calls[0]!.args.slice(0, 2)).toEqual(["honcho-pod", "honcho-x-"]);
  });
});

describe("setting up a server from the page (service)", () => {
  function setup(serverSsh = "") {
    const { bb, store } = fakeBb();
    const fake = fakeRunner({
      PROBE_SCRIPT: () => `account honcho|0|0\n${JSON.stringify({ hostname: "box", user: "root", layout: "none", version: "", envFile: "", updater: "", updaterConfig: "", diskPath: "", diskFree: "", diskTotal: "", apiHttp: "", port: "8000" })}`,
      KEY_SCRIPT: () => `{"ok":true,"key":"${FAKE_ADMIN}"}`,
    });
    const outputs: Array<[string, string]> = [];
    const adopted: unknown[] = [];
    const service = createServerService(bb, {
      runner: fake.runner, settings: { serverSsh: async () => serverSsh }, handlers: [...OPS_HANDLERS, ...podmanHandlers],
      secretOutput: (name, value) => outputs.push([name, value]),
      adopt: async facts => { adopted.push(facts); return { ok: true, baseUrl: apiAddress(facts), workspace: facts.workspace, target: facts.target }; },
    });
    return { service, fake, outputs, adopted, store };
  }

  it("plans a bootstrap on a named machine while no server is managed, and runs it there", async () => {
    const s = setup();
    const plan = await s.service.plan("bootstrap", { bindAddress: "10.0.0.5", apiPort: 18001 }, "root@box");
    expect(plan.facts).toMatchObject({ target: "root@box", bindAddress: "10.0.0.5", apiPort: 18001, user: "honcho" });
    expect(s.fake.calls[0]).toMatchObject({ target: "root@box", script: "PROBE_SCRIPT" });
    await s.service.confirm(plan.id);
    await s.service.idle();
    expect((await s.service.run(plan.id)).status).toBe("done");
    expect(s.fake.calls.slice(1).every(c => c.target === "root@box")).toBe(true);
    expect(s.outputs).toEqual([["new-server-admin-key", FAKE_ADMIN]]);
    // The key reaches neither the run nor the stored history.
    expect(JSON.stringify([...s.store.values()])).not.toContain(FAKE_ADMIN);

    expect(await s.service.useNew(plan.id)).toEqual({ ok: true, baseUrl: "http://10.0.0.5:18001", workspace: "hermes", target: "root@box" });
    expect(s.adopted).toEqual([{ target: "root@box", hostname: "box", bindAddress: "10.0.0.5", apiPort: 18001, workspace: "hermes" }]);
  });

  it("names another machine only for a set-up, and checks the login first", async () => {
    const s = setup("root@srv1");
    await expect(s.service.plan("restart", { role: "all" }, "root@box")).rejects.toThrow(/Only setting up a new server/);
    await expect(s.service.plan("bootstrap", {}, "-oProxyCommand=x")).rejects.toThrow(/isn't valid/);
    expect(s.fake.calls).toEqual([]);
  });

  it("switches only after a set-up that finished", async () => {
    const s = setup();
    await expect(s.service.useNew("nope")).rejects.toThrow(/no new server with that id/);
    const plan = await s.service.plan("bootstrap", {}, "local");
    await expect(s.service.useNew(plan.id)).rejects.toThrow(/no new server/);
    expect(s.adopted).toEqual([]);
  });
});

describe("switching bb to the new server", () => {
  const facts = { target: "local", bindAddress: "127.0.0.1", apiPort: 18002, workspace: "hermes" };
  function deps(over: Partial<AdoptDeps> = {}) {
    const values: Record<string, string | null> = { baseUrl: "http://old:8000", workspace: "hermes", serverSsh: null, preset: null };
    const sets: Array<Record<string, string | null>> = [];
    const replaced: string[] = []; const saved: string[] = [];
    let invalidated = 0;
    const d: AdoptDeps = {
      settings: { get: async () => ({ ...values }), experimental_set: async v => { sets.push(v); Object.assign(values, v); } },
      invalidate: () => { invalidated++; },
      readAdminKey: () => FAKE_ADMIN,
      mintWorkspaceKey: async (url, admin, ws) => { expect([url, admin, ws]).toEqual(["http://127.0.0.1:18002", FAKE_ADMIN, "hermes"]); return FAKE_WS_KEY; },
      saveKey: name => saved.push(name),
      replaceKey: async key => { replaced.push(key); },
      ...over,
    };
    return { d, values, sets, replaced, saved, invalidated: () => invalidated };
  }

  it("works out the address bb reaches the new API at", () => {
    expect(apiAddress(facts)).toBe("http://127.0.0.1:18002");
    expect(apiAddress({ ...facts, bindAddress: "0.0.0.0" })).toBe("http://127.0.0.1:18002");
    expect(apiAddress({ ...facts, target: "root@box", bindAddress: "0.0.0.0" })).toBe("http://box:18002");
    expect(apiAddress({ ...facts, target: "root@box", bindAddress: "10.0.0.5" })).toBe("http://10.0.0.5:18002");
    expect(() => apiAddress({ ...facts, target: "root@box", hostname: "box" })).toThrow(/only answers on box itself/);
    expect(newServerFacts({ target: "local", bindAddress: "127.0.0.1", apiPort: 1, workspace: "w", user: "u" })).toEqual({ target: "local", hostname: undefined, bindAddress: "127.0.0.1", apiPort: 1, workspace: "w" });
    expect(newServerFacts({ target: "local" })).toBeNull();
  });

  it("points bb at the new server and installs a workspace key through keys.replace", async () => {
    const t = deps();
    expect(await useNewServer(t.d, facts)).toEqual({ ok: true, baseUrl: "http://127.0.0.1:18002", workspace: "hermes", target: "local" });
    expect(t.sets).toEqual([{ baseUrl: "http://127.0.0.1:18002", workspace: "hermes", serverSsh: "local", preset: "self-hosted" }]);
    expect(t.replaced).toEqual([FAKE_WS_KEY]);
    expect(t.saved).toEqual(["new-server-workspace-key:hermes"]);
    expect(t.invalidated()).toBe(1);
  });

  it("puts the old settings back when the key doesn't work there", async () => {
    const t = deps({ replaceKey: async () => { throw new Error("The new key could not access this workspace. Nothing was changed."); } });
    await expect(useNewServer(t.d, facts)).rejects.toThrow("The new server didn't accept the key bb made for it, so bb kept using your old server. Nothing was changed.");
    expect(t.values).toEqual({ baseUrl: "http://old:8000", workspace: "hermes", serverSsh: null, preset: null });
  });

  it("changes nothing without the key, or when the new server doesn't answer", async () => {
    const missing = deps({ readAdminKey: () => null });
    await expect(useNewServer(missing.d, facts)).rejects.toThrow(/can't find the new server's key/);
    const down = deps({ mintWorkspaceKey: async () => { throw new Error(`refused ${FAKE_ADMIN}`); } });
    const error = await useNewServer(down.d, facts).then(() => new Error("switched"), (e: Error) => e);
    expect(error.message).toBe("The new server didn't answer at http://127.0.0.1:18002, or refused its own key. Nothing was changed.");
    expect([...missing.sets, ...down.sets]).toEqual([]);
  });

  it("reads the admin key from the new-keys file on bb's machine", () => {
    const home = mkdtempSync(join(tmpdir(), "honcho-r6keys-"));
    try {
      expect(readNewKey(newKeyName("new-server-admin-key"), { home })).toBeNull();
      newKeysFile({ home })("new-server-admin-key", FAKE_ADMIN);
      newKeysFile({ home })("admin-key", "other-value");
      expect(newKeyName("new-server-admin-key")).toBe("HONCHO_NEW_SERVER_ADMIN_KEY");
      expect(readNewKey("HONCHO_NEW_SERVER_ADMIN_KEY", { home })).toBe(FAKE_ADMIN);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

describe("the backups list", () => {
  it("lists native dumps read-only, newest first, and says there's no restore", async () => {
    const { bb } = fakeBb();
    const fake = fakeRunner({
      PROBE_SCRIPT: () => nativeProbeOutput(),
      NATIVE_LIST_BACKUPS_SCRIPT: () => '{"ok":true,"backups":[{"name":"20261116T000000Z.dump","bytes":2048,"at":1794787200}]}',
    });
    const service = createServerService(bb, { runner: fake.runner, settings: { serverSsh: async () => "root@srv1" }, handlers: OPS_HANDLERS });
    expect(await service.backups()).toEqual({ layout: "native-systemd", dir: "/var/backups/honcho", canRestore: false, backups: [{ name: "20261116T000000Z.dump", bytes: 2048, at: new Date(1794787200e3).toISOString() }] });
    expect(fake.calls[1]).toMatchObject({ script: "NATIVE_LIST_BACKUPS_SCRIPT", args: ["/var/backups/honcho"] });
  });

  it("lists a podman server's dumps under its own user, with restore", async () => {
    const { bb } = fakeBb();
    const owner = 'podman-owner honcho-pod|honcho-\n{"hostname":"hd02","user":"root","layout":"podman","version":"","envFile":"","updater":"","updaterConfig":"","diskPath":"","diskFree":"","diskTotal":"","apiHttp":"200","port":"8000"}';
    const fake = fakeRunner({ PROBE_SCRIPT: () => owner, LIST_BACKUPS_SCRIPT: () => '{"ok":true,"backups":[{"name":"honcho-backup-1.dump","bytes":10,"at":1}]}' });
    const service = createServerService(bb, { runner: fake.runner, settings: { serverSsh: async () => "root@hd02" }, handlers: podmanHandlers });
    const list = await service.backups();
    expect(list).toMatchObject({ layout: "podman", dir: "~honcho-pod/.local/share/honcho/backups", canRestore: true, backups: [{ name: "honcho-backup-1.dump" }] });
    expect(fake.calls[1]).toMatchObject({ script: "LIST_BACKUPS_SCRIPT", args: ["honcho-pod", "honcho-"] });
  });

  it("the native list script reads a directory and prints only safe names", () => {
    const dir = mkdtempSync(join(tmpdir(), "honcho-r6bk-"));
    try {
      writeFileSync(join(dir, "20261115T000000Z.dump"), "x");
      writeFileSync(join(dir, "notes.txt"), "x");
      writeFileSync(join(dir, "bad name.dump"), "x");
      const out = JSON.parse(execFileSync("bash", ["-s", "--", dir], { input: NATIVE_LIST_BACKUPS_SCRIPT, encoding: "utf8" }).trim().split("\n").pop()!);
      expect(out.ok).toBe(true);
      expect(out.backups.map((b: { name: string }) => b.name)).toEqual(["20261115T000000Z.dump"]);
      const empty = JSON.parse(execFileSync("bash", ["-s", "--", join(dir, "missing")], { input: NATIVE_LIST_BACKUPS_SCRIPT, encoding: "utf8" }).trim());
      expect(empty).toEqual({ ok: true, backups: [] });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
