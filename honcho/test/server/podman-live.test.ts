// Opt-in live test of the podman layout (Q70): HONCHO_R6_LIVE_PODMAN=1.
// Runs on bb's own machine (target "local") as the current user, in a throwaway
// rootless podman server: every name starts with honcho-r6test-bs, ports are
// 18070-18079, and everything is deleted at the end. It never touches another
// server. The minted admin key and the generated secrets stay in memory and in
// the throwaway server's 0600 files; assertions on them are booleans only.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runScript } from "../../lib/server/ssh";
import { HonchoClient } from "../../lib/honcho-client";
import { PODMAN_IMAGES } from "../../lib/server/podman";
import { bootstrapHandler, backupPodmanHandler, listPodmanBackups, migrateHandler, restorePodmanHandler, upgradePodmanHandler } from "../../lib/server/podman-changes";
import { UNINSTALL_SCRIPT } from "../../lib/server/scripts/podman";
import type { ChangeContext, ChangeHandler, ServerProfile } from "../../lib/server/types";

const LIVE = process.env.HONCHO_R6_LIVE_PODMAN === "1";
const USER = userInfo().username;
// Other slices share hd01 and the honcho-r6test- family, so this file owns honcho-r6test-bs*.
const PREFIX = "honcho-r6test-bs-";
const MPREFIX = "honcho-r6test-bsm-";
const PORT = 18070, OLD_PORT = 18071, TEMP_PORT = 18072, NATIVE_DB_PORT = 18073;
const OLD_IMAGE = PODMAN_IMAGES.honcho.replace(/:[^:]+$/, ":v3.6.0");
const NEW_TAG = "v3.6.1";
const NATIVE_DIR = join(homedir(), ".cache", "honcho-r6test-bsn");
const UNIT_DIR = join(homedir(), ".config", "systemd", "user");
const NATIVE_UNITS = ["honcho-r6test-bsn-api.service", "honcho-r6test-bsn-deriver.service", "honcho-r6test-bsn-embeddings.service", "honcho-r6test-bsn-update.timer"];
const WS = "r6test";

const nnp = () => /NoNewPrivs:\s*1/.test(readFileSync("/proc/self/status", "utf8"));
/** Rootless podman for the test's own fixtures (the fake native database). */
function podman(args: string[], input?: Buffer): string {
  const [cmd, argv] = nnp() ? ["systemd-run", ["--user", "--wait", "--pipe", "--quiet", "--collect", "podman", ...args]] : ["podman", args];
  return execFileSync(cmd as string, argv as string[], { input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });
}
const userctl = (...args: string[]) => execFileSync("systemctl", ["--user", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const quiet = (f: () => unknown) => { try { f(); } catch { /* cleanup */ } };

function profile(over: Partial<ServerProfile>): ServerProfile {
  return { target: "local", layout: "none", hostname: "hd01", honchoVersion: null, envFile: null, envSet: [], services: [], updater: null, diskFreeBytes: null, probedAt: new Date().toISOString(), ...over };
}

/** A minimal stand-in for the change engine: steps in order, rollback on failure. */
async function change<I>(handler: ChangeHandler<I>, raw: unknown, prof: ServerProfile, logs: string[] = [], secrets: Record<string, string> = {}) {
  const input = handler.parse(raw);
  const plan = handler.plan(input, prof);
  const ctx: ChangeContext = {
    runner: runScript, target: "local", profile: prof, log: t => logs.push(t), signal: new AbortController().signal,
    secret: async () => null, secretOutput: (name, value) => { secrets[name] = value; },
  };
  const done: string[] = [];
  for (const s of plan.steps) {
    try { await handler.run(s.id, input, ctx); done.push(s.id); }
    catch (error) {
      logs.push(`FAILED ${s.id}: ${(error as Error).message}`);
      await handler.rollback?.(input, ctx, done);
      throw new Error(`${handler.kind} failed at ${s.id}: ${(error as Error).message}\n${logs.join("\n")}`);
    }
  }
  return { plan, input, ctx, done, logs, secrets };
}

async function health(port: number): Promise<number> {
  try { return (await fetch(`http://127.0.0.1:${port}/health`)).status; } catch { return 0; }
}

async function teardown() {
  await Promise.all([PREFIX, MPREFIX].map(prefix => runScript("local", UNINSTALL_SCRIPT, { args: [USER, prefix, "all"], timeoutMs: 300_000 }).catch(() => null)));
  for (const unit of NATIVE_UNITS) quiet(() => userctl("disable", "--now", unit));
  quiet(() => userctl("stop", "honcho-r6test-bsn-update.service"));
  for (const unit of [...NATIVE_UNITS, "honcho-r6test-bsn-update.service"]) rmSync(join(UNIT_DIR, unit), { force: true });
  quiet(() => userctl("daemon-reload"));
  quiet(() => userctl("reset-failed"));
  quiet(() => userctl("stop", "honcho-r6test-bsn-db.service"));
  quiet(() => podman(["rm", "-f", "--ignore", "honcho-r6test-bsn-db"]));
  rmSync(NATIVE_DIR, { recursive: true, force: true });
}

function leftovers(): string[] {
  const found: string[] = [];
  found.push(...podman(["ps", "-a", "--format", "{{.Names}}"]).split("\n").filter(n => n.startsWith("honcho-r6test-bs")));
  found.push(...podman(["volume", "ls", "--format", "{{.Name}}"]).split("\n").filter(n => n.startsWith("honcho-r6test-bs")));
  found.push(...podman(["network", "ls", "--format", "{{.Name}}"]).split("\n").filter(n => n.startsWith("honcho-r6test-bs")));
  for (const dir of [join(homedir(), ".cache"), join(homedir(), ".config/containers/systemd"), UNIT_DIR, join(homedir(), ".config/honcho"), join(homedir(), ".local/share/honcho/backups")]) {
    if (existsSync(dir)) found.push(...readdirSync(dir).filter(n => n.startsWith("honcho-r6test-bs")).map(n => `${dir}/${n}`));
  }
  return found;
}

beforeAll(async () => { if (LIVE) await teardown(); }, 600_000);
afterAll(async () => {
  if (!LIVE) return;
  await teardown();
  expect(leftovers()).toEqual([]);
}, 600_000);

const state: { key?: string; backup?: string } = {};

it.skipIf(!LIVE)("bootstraps a podman server, mints a working admin key and keeps it out of the log", async () => {
  const logs: string[] = []; const secrets: Record<string, string> = {};
  await change(bootstrapHandler, { user: USER, prefix: PREFIX, apiPort: PORT, workspace: WS, images: { honcho: OLD_IMAGE } }, profile({}), logs, secrets);
  state.key = secrets["new-server-admin-key"];
  expect(typeof state.key === "string" && state.key.length > 20).toBe(true);
  expect(logs.some(l => l.includes(state.key!))).toBe(false);
  expect(await health(PORT)).toBe(200);
  const env = readFileSync(join(homedir(), ".config/honcho", `${PREFIX}api.env`), "utf8");
  expect(/^AUTH_JWT_SECRET=[0-9a-f]{64}$/m.test(env)).toBe(true);
  expect(logs.some(l => env.split("\n").some(line => line.startsWith("AUTH_JWT_SECRET=") && l.includes(line.slice(16))))).toBe(false);

  const client = new HonchoClient({ baseUrl: `http://127.0.0.1:${PORT}`, apiKey: state.key, workspace: WS });
  await client.getOrCreatePeer("alice");
  await client.getOrCreateSession("s1", { peers: { alice: {} } });
  await client.createMessages("s1", [{ content: "TESTER synthetic: I like green tea", peer_id: "alice" }]);
  expect((await client.listMessages("s1")).items.map(m => m.content)).toEqual(["TESTER synthetic: I like green tea"]);
}, 1_800_000);

it.skipIf(!LIVE)("upgrades by swapping the image tag, keeping the previous files", async () => {
  const prof = profile({ layout: "podman" });
  await change(upgradePodmanHandler, { user: USER, prefix: PREFIX, honcho: NEW_TAG }, prof);
  const api = readFileSync(join(homedir(), ".config/containers/systemd", `${PREFIX}api.container`), "utf8");
  expect(api).toContain(`Image=ghcr.io/plastic-labs/honcho:${NEW_TAG}`);
  const previous = readFileSync(join(homedir(), ".config/honcho", `${PREFIX}previous`, `${PREFIX}api.container`), "utf8");
  expect(previous).toContain(`Image=${OLD_IMAGE}`);
  expect(await health(PORT)).toBe(200);
  // Same tag again: a re-pull and restart.
  await change(upgradePodmanHandler, { user: USER, prefix: PREFIX, honcho: NEW_TAG }, prof);
  const client = new HonchoClient({ baseUrl: `http://127.0.0.1:${PORT}`, apiKey: state.key, workspace: WS });
  expect((await client.listMessages("s1")).items).toHaveLength(1);
}, 1_800_000);

it.skipIf(!LIVE)("backs up and restores the database", async () => {
  const prof = profile({ layout: "podman" });
  await change(backupPodmanHandler, { user: USER, prefix: PREFIX }, prof);
  const backups = await listPodmanBackups(runScript, "local", { user: USER, prefix: PREFIX });
  state.backup = backups.find(b => b.name.startsWith(`${PREFIX}backup-`))?.name;
  expect(state.backup).toBeTruthy();
  const client = new HonchoClient({ baseUrl: `http://127.0.0.1:${PORT}`, apiKey: state.key, workspace: WS });
  await client.createMessages("s1", [{ content: "TESTER synthetic: after the backup", peer_id: "alice" }]);
  expect((await client.listMessages("s1")).items).toHaveLength(2);
  const { plan } = await change(restorePodmanHandler, { user: USER, prefix: PREFIX, backup: state.backup }, prof);
  expect(plan.confirmText).toBe(state.backup);
  expect((await client.listMessages("s1")).items.map(m => m.content)).toEqual(["TESTER synthetic: I like green tea"]);
}, 1_800_000);

it.skipIf(!LIVE)("migrates a fake native server into podman, switches ports, and rolls back", async () => {
  // A fake "native" server: a plain Postgres container holding a copy of the
  // bootstrapped data, an env file under a temp dir, and user units posing as
  // the native services (the API is a tiny static server answering /health).
  mkdirSync(join(NATIVE_DIR, "www"), { recursive: true, mode: 0o700 });
  writeFileSync(join(NATIVE_DIR, "www", "health"), "native");
  const pw = randomBytes(18).toString("hex");
  writeFileSync(join(NATIVE_DIR, "db.env"), `POSTGRES_PASSWORD=${pw}\n`, { mode: 0o600 });
  // A transient user service in the foreground: `podman run -d` through systemd-run loses its conmon when the wrapper unit ends.
  execFileSync("systemd-run", ["--user", "--unit=honcho-r6test-bsn-db", "--collect", "podman", "run", "--rm", "--name", "honcho-r6test-bsn-db", "--label", "io.bb.honcho-r6test-bs=1", "-p", `127.0.0.1:${NATIVE_DB_PORT}:5432`, "--env-file", join(NATIVE_DIR, "db.env"), PODMAN_IMAGES.postgres], { stdio: "ignore" });
  for (let i = 0; i < 60; i++) { try { podman(["exec", "honcho-r6test-bsn-db", "pg_isready", "-U", "postgres"]); break; } catch { await new Promise(r => setTimeout(r, 1000)); } }
  await new Promise(r => setTimeout(r, 2000));
  const dump = readFileSync(join(homedir(), ".local/share/honcho/backups", state.backup!));
  podman(["exec", "-i", "honcho-r6test-bsn-db", "pg_restore", "-U", "postgres", "-d", "postgres", "--no-owner", "--no-privileges", "--exit-on-error"], dump);

  const podEnv = readFileSync(join(homedir(), ".config/honcho", `${PREFIX}api.env`), "utf8").split("\n")
    .filter(l => /^[A-Z]/.test(l) && !/^(DB_CONNECTION_URI|CACHE_URL|EMBEDDING_MODEL_CONFIG__OVERRIDES__BASE_URL|LOG_LEVEL)=/.test(l));
  const envFile = join(NATIVE_DIR, "honcho.env");
  writeFileSync(envFile, [
    "# fake native env (test only)",
    ...podEnv,
    `DB_CONNECTION_URI=postgresql+psycopg://postgres:${pw}@127.0.0.1:${NATIVE_DB_PORT}/postgres`,
    "CACHE_URL=redis://127.0.0.1:6399/0",
    `POSTGRES_PASSWORD=${pw}`,
    "EMBEDDING_MODEL_CONFIG__OVERRIDES__BASE_URL=http://127.0.0.1:8081/v1",
    "HONCHO_EMBEDDING_TOKENIZER_PATH=/opt/fake/tokenizer.json",
    'export LOG_LEVEL="INFO"',
    "",
  ].join("\n"), { mode: 0o600 });

  const python = execFileSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).trim();
  mkdirSync(UNIT_DIR, { recursive: true });
  const svc = (desc: string, exec: string) => `[Unit]\nDescription=${desc}\n[Service]\nExecStart=${exec}\n[Install]\nWantedBy=default.target\n`;
  writeFileSync(join(UNIT_DIR, NATIVE_UNITS[0]!), svc("r6 fake native api", `${python} -m http.server ${OLD_PORT} --bind 127.0.0.1 --directory ${join(NATIVE_DIR, "www")}`));
  writeFileSync(join(UNIT_DIR, NATIVE_UNITS[1]!), svc("r6 fake native deriver", "/bin/sleep infinity"));
  writeFileSync(join(UNIT_DIR, NATIVE_UNITS[2]!), svc("r6 fake native embeddings", "/bin/sleep infinity"));
  writeFileSync(join(UNIT_DIR, "honcho-r6test-bsn-update.service"), "[Unit]\nDescription=r6 fake updater\n[Service]\nType=oneshot\nExecStart=/bin/true\n");
  writeFileSync(join(UNIT_DIR, NATIVE_UNITS[3]!), "[Unit]\nDescription=r6 fake updater timer\n[Timer]\nOnCalendar=yearly\n[Install]\nWantedBy=timers.target\n");
  userctl("daemon-reload");
  userctl("enable", "--now", ...NATIVE_UNITS);
  for (let i = 0; i < 20 && await health(OLD_PORT) !== 200; i++) await new Promise(r => setTimeout(r, 500));
  expect(await health(OLD_PORT)).toBe(200);

  const prof = profile({
    layout: "native-systemd", envFile,
    services: [
      { role: "api", unit: NATIVE_UNITS[0]!, active: "active", enabled: true, since: null },
      { role: "deriver", unit: NATIVE_UNITS[1]!, active: "active", enabled: true, since: null },
      { role: "embeddings", unit: NATIVE_UNITS[2]!, active: "active", enabled: true, since: null },
      { role: "update", unit: NATIVE_UNITS[3]!, active: "active", enabled: true, since: null },
    ],
  });
  const raw = { user: USER, prefix: MPREFIX, oldPort: OLD_PORT, tempPort: TEMP_PORT, nativeScope: "user" };
  const { plan, input, ctx, done, logs } = await change(migrateHandler, raw, prof);
  expect(plan.confirmText).toBe("hd01");
  expect(logs.join("\n")).toMatch(/Old: 1 workspaces, 1 messages\. New: 1 workspaces, 1 messages\./);

  // Switched: the old units are stopped and turned off but still installed; the new API holds the old port.
  const isActive = (u: string) => { try { return userctl("is-active", u).trim(); } catch (e) { return String((e as { stdout?: string }).stdout ?? "").trim(); } };
  const isEnabled = (u: string) => { try { return userctl("is-enabled", u).trim(); } catch (e) { return String((e as { stdout?: string }).stdout ?? "").trim(); } };
  expect(isActive(NATIVE_UNITS[0]!)).toBe("inactive");
  expect(isEnabled(NATIVE_UNITS[0]!)).toBe("disabled");
  expect(isEnabled(NATIVE_UNITS[3]!)).toBe("disabled");
  expect(existsSync(join(UNIT_DIR, NATIVE_UNITS[0]!))).toBe(true);
  // The same signing secret was copied server-side, so the bootstrap key works on the migrated server.
  const moved = new HonchoClient({ baseUrl: `http://127.0.0.1:${OLD_PORT}`, apiKey: state.key, workspace: WS });
  expect((await moved.listMessages("s1")).items.map(m => m.content)).toEqual(["TESTER synthetic: I like green tea"]);
  expect(await health(TEMP_PORT)).toBe(0);
  const newEnv = readFileSync(join(homedir(), ".config/honcho", `${MPREFIX}api.env`), "utf8");
  expect(newEnv.includes("HONCHO_EMBEDDING_TOKENIZER_PATH")).toBe(false);
  expect(newEnv.includes(`EMBEDDING_MODEL_CONFIG__OVERRIDES__BASE_URL=http://${MPREFIX}embeddings:8081/v1`)).toBe(true);
  expect(newEnv.includes(`DB_CONNECTION_URI=postgresql+psycopg://honcho:`)).toBe(true);
  expect(newEnv.includes("127.0.0.1:6399")).toBe(false);
  expect(/^LOG_LEVEL=INFO$/m.test(newEnv)).toBe(true);
  expect(newEnv.split("\n").find(l => l.startsWith("AUTH_JWT_SECRET=")) === podEnv.find(l => l.startsWith("AUTH_JWT_SECRET="))).toBe(true);

  // Roll back: the new services go, the old ones come back as they were.
  await migrateHandler.rollback!(input, ctx, done);
  expect(isActive(NATIVE_UNITS[0]!)).toBe("active");
  expect(isEnabled(NATIVE_UNITS[0]!)).toBe("enabled");
  expect(isEnabled(NATIVE_UNITS[3]!)).toBe("enabled");
  for (let i = 0; i < 20 && await health(OLD_PORT) !== 200; i++) await new Promise(r => setTimeout(r, 500));
  expect(await (await fetch(`http://127.0.0.1:${OLD_PORT}/health`)).text()).toBe("native");
  expect(existsSync(join(homedir(), ".config/containers/systemd", `${MPREFIX}api.container`))).toBe(false);
}, 3_600_000);
