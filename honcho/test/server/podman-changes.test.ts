import { describe, expect, it } from "vitest";
import type { RunOptions, RunResult, Runner } from "../../lib/server/ssh";
import type { ChangeContext, ChangeHandler, ServerProfile } from "../../lib/server/types";
import {
  backupPodmanHandler, bootstrapHandler, honchoImage, listPodmanBackups, migrateHandler, podmanHandlers, restorePodmanHandler, upgradePodmanHandler,
} from "../../lib/server/podman-changes";
import { PODMAN_IMAGES } from "../../lib/server/podman";
import * as S from "../../lib/server/scripts/podman";
import { OPS_HANDLERS } from "../../lib/server/ops-handlers";
import { createChangeEngine } from "../../lib/server/changes";
import { nativeProfile } from "./fakes";

const NAMES = new Map(Object.entries(S).map(([name, text]) => [text as string, name]));
// Assembled at runtime so the secret scan never sees a key-shaped literal.
const FAKE_KEY = ["synthetic", "admin", "key", "for", "tests"].join("-");

interface Call { target: string; script: string; args: string[]; input?: string; timeoutMs?: number }
/** A fake Runner: records each call by script name and answers from `replies` (default {"ok":true}). */
function fakeRunner(replies: Partial<Record<string, (call: Call) => Partial<RunResult> | string>> = {}) {
  const calls: Call[] = [];
  const runner: Runner = async (target, script, options: RunOptions = {}) => {
    const name = NAMES.get(script) ?? "UNKNOWN";
    const call: Call = { target, script: name, args: options.args ?? [], input: options.input, timeoutMs: options.timeoutMs };
    calls.push(call);
    const reply = replies[name]?.(call) ?? 'progress line\n{"ok":true}';
    return typeof reply === "string" ? { code: 0, stdout: reply, stderr: "", timedOut: false } : { code: 0, stdout: "", stderr: "", timedOut: false, ...reply };
  };
  return { runner, calls, names: () => calls.map(c => c.script) };
}

function profile(over: Partial<ServerProfile> = {}): ServerProfile {
  return { target: "root@box", layout: "none", hostname: "box", honchoVersion: null, envFile: null, envSet: [], services: [], updater: null, diskFreeBytes: null, probedAt: "2026-11-16T00:00:00Z", ...over };
}
const NATIVE = profile({
  layout: "native-systemd", envFile: "/etc/honcho/honcho.env", hostname: "hd02",
  services: [
    { role: "api", unit: "honcho-api.service", active: "active", enabled: true, since: null },
    { role: "deriver", unit: "honcho-deriver.service", active: "active", enabled: true, since: null },
    { role: "embeddings", unit: "honcho-embeddings.service", active: "active", enabled: true, since: null },
    { role: "mcp", unit: "honcho-mcp.service", active: "active", enabled: true, since: null },
    { role: "update", unit: "honcho-update.service", active: "failed", enabled: false, since: null },
    { role: "update", unit: "honcho-update.timer", active: "active", enabled: true, since: null },
    { role: "database", unit: "postgresql-15.service", active: "active", enabled: true, since: null },
  ],
});

function context(runner: Runner, prof: ServerProfile, withSecretOutput = true) {
  const logs: string[] = []; const secrets: Array<[string, string]> = [];
  const ctx: ChangeContext = {
    runner, target: prof.target, profile: prof, log: t => logs.push(t), signal: new AbortController().signal, secret: async () => null,
    ...(withSecretOutput ? { secretOutput: (name: string, value: string) => { secrets.push([name, value]); } } : {}),
  };
  return { ctx, logs, secrets };
}

async function runAll<I>(handler: ChangeHandler<I>, raw: unknown, ctx: ChangeContext) {
  const input = handler.parse(raw);
  const plan = handler.plan(input, ctx.profile);
  for (const s of plan.steps) await handler.run(s.id, input, ctx);
  return { input, plan };
}

describe("podman handlers", () => {
  it("exports one handler per kind, each with plain-words backup and rollback text", () => {
    expect(podmanHandlers.map(h => h.kind)).toEqual(["bootstrap", "upgrade", "backup", "restore", "migrate", "migrate-rollback"]);
    const plans = [
      bootstrapHandler.plan(bootstrapHandler.parse({}), profile()),
      upgradePodmanHandler.plan(upgradePodmanHandler.parse({ honcho: "v3.6.1" }), profile({ layout: "podman" })),
      backupPodmanHandler.plan(backupPodmanHandler.parse({}), profile({ layout: "podman" })),
      restorePodmanHandler.plan(restorePodmanHandler.parse({ backup: "honcho-backup-20261116T000000Z.dump" }), profile({ layout: "podman" })),
      migrateHandler.plan(migrateHandler.parse({}), NATIVE),
    ];
    for (const plan of plans) {
      expect(plan.backup).toBeTruthy();
      expect(plan.rollback).toBeTruthy();
      expect(new Set(plan.steps.map(s => s.id)).size).toBe(plan.steps.length);
      for (const text of [plan.title, plan.backup!, plan.rollback!, ...plan.steps.map(s => `${s.title} ${s.detail ?? ""}`)]) {
        expect(text).not.toMatch(/\b(tokens?|peers?|conclusions?|scope|harness)\b/i);
      }
    }
  });

  describe("bootstrap", () => {
    it("plans only for a server without Honcho", () => {
      const input = bootstrapHandler.parse({});
      expect(() => bootstrapHandler.plan(input, profile({ layout: "native-systemd" }))).toThrow(/already runs Honcho/);
      const plan = bootstrapHandler.plan(input, profile({ target: "local" }));
      expect(plan.title).toBe("Set up a Honcho server on this machine");
      expect(plan.steps.map(s => s.id)).toEqual(["check", "user", "files", "secrets", "pull", "start", "health", "workspace", "key"]);
      expect(plan.confirmText).toBeNull();
    });

    it("rejects bad input before planning", () => {
      expect(() => bootstrapHandler.parse({ apiPort: 22 })).toThrow(/1024/);
      expect(() => bootstrapHandler.parse({ workspace: "a b" })).toThrow();
      expect(() => bootstrapHandler.parse({ extra: 1 })).toThrow();
    });

    it("runs fixed scripts with the user and prefix first, and hands the admin key only to secretOutput", async () => {
      const fake = fakeRunner({ KEY_SCRIPT: () => `{"ok":true,"key":"${FAKE_KEY}"}` });
      const { ctx, logs, secrets } = context(fake.runner, profile());
      await runAll(bootstrapHandler, { user: "kayg", prefix: "honcho-r6test-", apiPort: 18000, workspace: "r6test" }, ctx);
      expect(fake.names()).toEqual(["CHECK_SCRIPT", "USER_SCRIPT", "WRITE_SCRIPT", "FRESH_ENV_SCRIPT", "PULL_SCRIPT", "UNITS_SCRIPT", "HEALTH_SCRIPT", "WORKSPACE_SCRIPT", "KEY_SCRIPT"]);
      for (const call of fake.calls) {
        expect(call.target).toBe("root@box");
        expect(call.args.slice(0, 2)).toEqual(["kayg", "honcho-r6test-"]);
      }
      expect(fake.calls[0]!.args).toEqual(["kayg", "honcho-r6test-", "127.0.0.1", "18000"]);
      const write = fake.calls[2]!;
      expect(write.input!.split("\n").filter(Boolean).map(l => l.split(" ")[1]).sort()).toContain("honcho-r6test-api.env.base");
      expect(fake.calls[4]!.args.slice(2).sort()).toEqual(Object.values(PODMAN_IMAGES).sort());
      expect(fake.calls[5]!.args.slice(2)).toEqual(["start", "db", "cache", "embeddings", "api", "deriver"]);
      expect(fake.calls[7]!.args.slice(2)).toEqual(["r6test"]);
      expect(secrets).toEqual([["new-server-admin-key", FAKE_KEY]]);
      expect(logs.join("\n")).not.toContain(FAKE_KEY);
      expect(logs).toContain("Made an admin key and handed it to bb.");
      expect(logs).toContain("progress line");
    });

    it("won't mint a key it can't hand back, and never leaks one through an error", async () => {
      const fake = fakeRunner({ KEY_SCRIPT: () => ({ code: 1, stdout: `${FAKE_KEY}\nnot json` }) });
      const without = context(fake.runner, profile(), false);
      const input = bootstrapHandler.parse({});
      await expect(bootstrapHandler.run("check", input, without.ctx)).rejects.toThrow(/can't receive the new server's admin key/);
      await expect(bootstrapHandler.run("key", input, without.ctx)).rejects.toThrow(/can't receive the new server's admin key/);
      expect(fake.calls).toHaveLength(0);
      const withOut = context(fake.runner, profile());
      const error = (await bootstrapHandler.run("key", input, withOut.ctx).catch(e => e)) as Error & { result?: unknown };
      expect(error.message).toBe("The server script failed.");
      expect(error.result).toBeUndefined();
      expect(JSON.stringify(error)).not.toContain(FAKE_KEY);
      expect(withOut.logs.join("\n")).not.toContain(FAKE_KEY);
    });

    it("turns a script's {ok:false} into its plain-words error", async () => {
      const fake = fakeRunner({ CHECK_SCRIPT: () => '{"ok":false,"error":"Port 8000 is already in use on the server."}' });
      const { ctx } = context(fake.runner, profile());
      await expect(bootstrapHandler.run("check", bootstrapHandler.parse({}), ctx)).rejects.toThrow("Port 8000 is already in use on the server.");
    });

    it("rolls back by removing what it made, once it could have made anything", async () => {
      const fake = fakeRunner();
      const { ctx } = context(fake.runner, profile());
      const input = bootstrapHandler.parse({});
      await bootstrapHandler.rollback!(input, ctx, ["check"]);
      expect(fake.calls).toHaveLength(0);
      await bootstrapHandler.rollback!(input, ctx, ["check", "user"]);
      expect(fake.calls.map(c => [c.script, c.args])).toEqual([["UNINSTALL_SCRIPT", ["honcho", "honcho-", "data"]]]);
    });
  });

  describe("upgrade (podman)", () => {
    it("turns a tag into the pinned image's repository and rejects junk", () => {
      expect(honchoImage("v3.6.1")).toBe("ghcr.io/plastic-labs/honcho:v3.6.1");
      expect(honchoImage("ghcr.io/example/honcho:v9")).toBe("ghcr.io/example/honcho:v9");
      expect(() => honchoImage("v1; rm -rf /")).toThrow(/isn't valid/);
      expect(() => upgradePodmanHandler.parse({ honcho: "v3.6.1", cache: "nope nope" })).toThrow(/cache image/);
    });

    it("plans only for the podman layout", () => {
      const input = upgradePodmanHandler.parse({ honcho: "v3.6.1" });
      expect(() => upgradePodmanHandler.plan(input, NATIVE)).toThrow(/isn't in bb's podman layout/);
      const plan = upgradePodmanHandler.plan(input, profile({ layout: "podman" }));
      expect(plan.title).toBe("Upgrade Honcho to v3.6.1");
      expect(upgradePodmanHandler.parse({}).honcho).toBe(PODMAN_IMAGES.honcho);
      expect(plan.steps.map(s => s.id)).toEqual(["backup", "pull", "swap", "restart", "health"]);
      expect(plan.backup).toMatch(/database dump/);
    });

    it("dumps and keeps the previous files, then swaps tags and restarts", async () => {
      const fake = fakeRunner();
      const { ctx } = context(fake.runner, profile({ layout: "podman" }));
      await runAll(upgradePodmanHandler, { honcho: "v3.6.1", cache: "docker.io/valkey/valkey:8.1.12" }, ctx);
      expect(fake.calls.map(c => [c.script, c.args.slice(2)])).toEqual([
        ["DUMP_SCRIPT", ["pre-upgrade"]],
        ["SAVE_PREVIOUS_SCRIPT", []],
        ["PULL_SCRIPT", ["ghcr.io/plastic-labs/honcho:v3.6.1", "docker.io/valkey/valkey:8.1.12"]],
        ["SWAP_IMAGE_SCRIPT", ["honcho", "ghcr.io/plastic-labs/honcho:v3.6.1"]],
        ["SWAP_IMAGE_SCRIPT", ["cache", "docker.io/valkey/valkey:8.1.12"]],
        ["UNITS_SCRIPT", ["restart", "cache", "api", "deriver"]],
        ["HEALTH_SCRIPT", ["600", "with-embeddings"]],
      ]);
    });

    it("rolls back to the previous tags, and restores the dump if the old version won't start", async () => {
      const input = upgradePodmanHandler.parse({ honcho: "v3.6.1" });
      const ok = fakeRunner();
      await upgradePodmanHandler.rollback!(input, context(ok.runner, profile({ layout: "podman" })).ctx, ["backup", "pull"]);
      expect(ok.calls).toHaveLength(0);
      await upgradePodmanHandler.rollback!(input, context(ok.runner, profile({ layout: "podman" })).ctx, ["backup", "pull", "swap", "restart"]);
      expect(ok.names()).toEqual(["RESTORE_PREVIOUS_SCRIPT", "UNITS_SCRIPT", "HEALTH_SCRIPT"]);

      let healthCalls = 0;
      const bad = fakeRunner({ HEALTH_SCRIPT: () => (++healthCalls === 1 ? '{"ok":false,"error":"The API didn\'t pass its health check in time."}' : '{"ok":true}') });
      const { ctx, logs } = context(bad.runner, profile({ layout: "podman" }));
      await upgradePodmanHandler.rollback!(input, ctx, ["backup", "pull", "swap", "restart"]);
      expect(bad.calls.map(c => [c.script, c.args.slice(2)])).toEqual([
        ["RESTORE_PREVIOUS_SCRIPT", []],
        ["UNITS_SCRIPT", ["restart", "api", "deriver"]],
        ["HEALTH_SCRIPT", ["300", "with-embeddings"]],
        ["UNITS_SCRIPT", ["stop", "deriver", "api"]],
        ["RESTORE_SCRIPT", ["latest:pre-upgrade"]],
        ["UNITS_SCRIPT", ["start", "api", "deriver"]],
        ["HEALTH_SCRIPT", ["300", "api-only"]],
      ]);
      expect(logs.join("\n")).toMatch(/restoring the dump taken before the upgrade/);
    });
  });

  describe("backup and restore (podman)", () => {
    it("backs up without changing anything", async () => {
      const fake = fakeRunner();
      const { ctx } = context(fake.runner, profile({ layout: "podman" }));
      const { plan } = await runAll(backupPodmanHandler, { user: "kayg", prefix: "honcho-r6test-" }, ctx);
      expect(plan.steps.map(s => s.id)).toEqual(["dump"]);
      expect(fake.calls.map(c => [c.script, c.args])).toEqual([["DUMP_SCRIPT", ["kayg", "honcho-r6test-", "backup"]]]);
      expect(() => backupPodmanHandler.plan(backupPodmanHandler.parse({}), NATIVE)).toThrow();
    });

    it("restores behind typed confirmation of the backup name, after a safety dump", async () => {
      expect(() => restorePodmanHandler.parse({ backup: "../etc/passwd" })).toThrow();
      expect(() => restorePodmanHandler.plan(restorePodmanHandler.parse({ backup: "other-backup-1.dump" }), profile({ layout: "podman" }))).toThrow(/another server/);
      const fake = fakeRunner();
      const { ctx } = context(fake.runner, profile({ layout: "podman" }));
      const name = "honcho-backup-20261116T000000Z.dump";
      const { plan } = await runAll(restorePodmanHandler, { backup: name }, ctx);
      expect(plan.confirmText).toBe(name);
      expect(fake.calls.map(c => [c.script, c.args.slice(2)])).toEqual([
        ["DUMP_SCRIPT", ["pre-restore"]],
        ["UNITS_SCRIPT", ["stop", "deriver", "api"]],
        ["RESTORE_SCRIPT", [name]],
        ["UNITS_SCRIPT", ["start", "api", "deriver"]],
        ["HEALTH_SCRIPT", ["300", "api-only"]],
      ]);
    });

    it("rolls a failed restore back to the safety dump", async () => {
      const input = restorePodmanHandler.parse({ backup: "honcho-backup-20261116T000000Z.dump" });
      const fake = fakeRunner();
      await restorePodmanHandler.rollback!(input, context(fake.runner, profile({ layout: "podman" })).ctx, ["safety"]);
      expect(fake.calls).toHaveLength(0);
      await restorePodmanHandler.rollback!(input, context(fake.runner, profile({ layout: "podman" })).ctx, ["safety", "stop"]);
      expect(fake.calls.find(c => c.script === "RESTORE_SCRIPT")!.args.slice(2)).toEqual(["latest:pre-restore"]);
    });

    it("lists backups newest first with ISO times", async () => {
      const fake = fakeRunner({ LIST_BACKUPS_SCRIPT: () => '{"ok":true,"backups":[{"name":"honcho-backup-20261116T000000Z.dump","bytes":42,"at":1763251200}]}' });
      expect(await listPodmanBackups(fake.runner, "local")).toEqual([{ name: "honcho-backup-20261116T000000Z.dump", bytes: 42, at: "2025-11-16T00:00:00.000Z" }]);
      expect(fake.calls[0]!.args).toEqual(["honcho", "honcho-"]);
    });
  });

  describe("migrate", () => {
    it("plans every step for a native-systemd server, behind typed confirmation of its name", () => {
      const input = migrateHandler.parse({});
      expect(() => migrateHandler.plan(input, profile({ layout: "podman" }))).toThrow(/systemd services/);
      expect(() => migrateHandler.plan(input, { ...NATIVE, envFile: null })).toThrow(/env file/);
      const plan = migrateHandler.plan(input, NATIVE);
      expect(plan.title).toBe("Move hd02 to podman");
      expect(plan.confirmText).toBe("hd02");
      expect(plan.steps.map(s => s.id)).toEqual(["check", "stop-old", "dump", "user", "files", "env", "pull", "start-db", "restore", "start", "health", "verify", "switch", "final-health"]);
      const detail = Object.fromEntries(plan.steps.map(s => [s.id, `${s.title} ${s.detail ?? ""}`]));
      expect(detail["stop-old"]).toContain("honcho-api.service, honcho-deriver.service");
      expect(detail.files).toContain("port 8100");
      expect(detail.env).toMatch(/no value leaves the server/);
      expect(detail.switch).toContain("honcho-api.service, honcho-deriver.service, honcho-embeddings.service, honcho-update.timer");
      expect(detail.switch).toContain("stay installed");
      expect(detail.switch).toContain("port 8000");
      expect(detail.switch).toContain("honcho-mcp.service, postgresql-15.service keep running");
      expect(plan.rollback).toMatch(/turns the old services back on/);
      expect(plan.backup).toMatch(/dump of the old database/);
    });

    it("rejects a temporary port equal to the old one", () => {
      expect(() => migrateHandler.parse({ oldPort: 9000, tempPort: 9000 })).toThrow(/must differ/);
    });

    it("runs the steps with the old env file, ports, model and units as arguments", async () => {
      const fake = fakeRunner();
      const { ctx } = context(fake.runner, NATIVE);
      await runAll(migrateHandler, { tempPort: 8200 }, ctx);
      const units = ["honcho-api.service", "honcho-deriver.service", "honcho-embeddings.service", "honcho-update.timer"];
      expect(fake.calls.map(c => [c.script, c.args.slice(2)])).toEqual([
        ["NATIVE_CHECK_SCRIPT", ["/etc/honcho/honcho.env", "system", "8000", "8200", "BAAI/bge-large-en-v1.5", ...units]],
        ["NATIVE_UNITS_SCRIPT", ["system", "stop", ...units]],
        ["NATIVE_DUMP_SCRIPT", ["/etc/honcho/honcho.env", PODMAN_IMAGES.postgres]],
        ["USER_SCRIPT", []],
        ["WRITE_SCRIPT", []],
        ["MIGRATE_ENV_SCRIPT", ["/etc/honcho/honcho.env"]],
        ["PULL_SCRIPT", Object.values(PODMAN_IMAGES)],
        ["UNITS_SCRIPT", ["start", "db", "cache"]],
        ["RESTORE_SCRIPT", ["latest:migrate"]],
        ["UNITS_SCRIPT", ["start", "embeddings", "api", "deriver"]],
        ["HEALTH_SCRIPT", ["1200", "with-embeddings"]],
        ["VERIFY_SCRIPT", ["/etc/honcho/honcho.env", PODMAN_IMAGES.postgres]],
        ["NATIVE_UNITS_SCRIPT", ["system", "switch", ...units]],
        ["SET_PORT_SCRIPT", ["8000"]],
        ["UNITS_SCRIPT", ["restart", "api", "deriver"]],
        ["HEALTH_SCRIPT", ["300", "with-embeddings"]],
      ]);
      // The new env file is built on the server: no env content travels in the payload.
      const write = fake.calls.find(c => c.script === "WRITE_SCRIPT")!;
      expect(write.input).not.toMatch(/api\.env/);
      expect(Buffer.from(write.input!.split("\n").find(l => l.includes("honcho-api.container"))!.split(" ")[2]!, "base64").toString()).toContain("PublishPort=127.0.0.1:8200:8000");
    });

    it("rolls back: removes the new services, then puts the old ones back as they were", async () => {
      const input = migrateHandler.parse({});
      const none = fakeRunner();
      await migrateHandler.rollback!(input, context(none.runner, NATIVE).ctx, ["check"]);
      expect(none.calls).toHaveLength(0);
      const early = fakeRunner();
      await migrateHandler.rollback!(input, context(early.runner, NATIVE).ctx, ["check", "stop-old", "dump"]);
      expect(early.calls.map(c => [c.script, c.args.slice(2, 4)])).toEqual([["NATIVE_UNITS_SCRIPT", ["system", "restore"]]]);
      const partial = fakeRunner();
      await migrateHandler.rollback!(input, context(partial.runner, NATIVE).ctx, ["check", "stop-old", "dump", "user"]);
      expect(partial.names()).toEqual(["UNINSTALL_SCRIPT", "NATIVE_UNITS_SCRIPT"]);
      const late = fakeRunner();
      await migrateHandler.rollback!(input, context(late.runner, NATIVE).ctx, ["check", "stop-old", "dump", "user", "files", "env", "pull", "start-db", "restore", "start", "health", "verify", "switch"]);
      expect(late.calls.map(c => [c.script, c.args.slice(2, 4)])).toEqual([["UNINSTALL_SCRIPT", ["data"]], ["NATIVE_UNITS_SCRIPT", ["system", "restore"]]]);
    });
  });

  it("shares the upgrade and backup kinds with the native handlers: the server's layout picks one", async () => {
    const handlers = [...OPS_HANDLERS, ...podmanHandlers];
    const pick = async (prof: ServerProfile, kind: "upgrade" | "backup") => {
      const store = new Map<string, unknown>();
      const engine = createChangeEngine({
        kv: { get: async <T>(k: string) => store.get(k) as T, set: async (k: string, v: unknown) => { store.set(k, v); } },
        runner: fakeRunner().runner, handlers, current: async () => ({ target: prof.target, profile: prof }), publish: () => {}, redact: t => t,
      });
      return (await engine.plan(kind, {})).title;
    };
    expect(await pick(profile({ layout: "podman" }), "upgrade")).toBe(`Upgrade Honcho to ${PODMAN_IMAGES.honcho.split(":").pop()}`);
    expect(await pick(profile({ layout: "podman" }), "backup")).toBe("Back up the Honcho server");
    expect(await pick(nativeProfile(), "backup")).not.toBe("Back up the Honcho server");
    expect(await pick(nativeProfile(), "upgrade")).not.toMatch(/^Upgrade Honcho to v/);
  });
});
