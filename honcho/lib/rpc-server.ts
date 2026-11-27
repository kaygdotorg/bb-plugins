// RPC surface for the Memory page and the thread context card. Delegates to the slice
// services; peers, privacy and connection are small enough to live here.

import { defineRpcContract, experimental_PluginRpcRefusal, type BbPluginApi, type StandardSchemaV1 } from "@get-bb/plugin-sdk";
import type {
  ActivityKind, BackfillService, CaptureService, ConnectionView, Deps, HarnessService, MemoryInjection,
  PrivacySettings, RecallService, RpcMethods, SettingKey,
} from "./contract.js";
import { z } from "zod";
import { createHash } from "node:crypto";
import { redact, unsafePattern } from "./redact.js";
import { DENY_ENTRY_MAX, DENY_LIST_MAX, denyEntryProblem } from "./capture/deny.js";
import { PROVIDER_PEERS } from "./mapping.js";
import { createKeyService } from "./keys.js";
import type { HonchoSettings } from "./settings.js";
import { createGroupService } from "./groups.js";
import { createSettingsService, SETTING_KEYS } from "./settings-service.js";
import type { ServerService } from "./server/service.js";

export interface Services {
  settings?: HonchoSettings;
  /** `privacyChanged` (capture) drops cached deny decisions and re-evaluates held threads. */
  capture: CaptureService & { privacyChanged?(): void; groupForgotten?(group: string): void };
  recall: RecallService & { injections(input: { threadId: string; since?: number }): Promise<MemoryInjection[]>; forgetConclusions?(ids: string[]): void };
  harness: HarnessService;
  backfill: BackfillService;
  deps: Deps & { isCloud(): Promise<boolean> };
  /** ~/.honcho/config.json by default; settings.get reads it to say where each value comes from. */
  configPath?: string;
  /** bb-secrets values for redaction (privacy.test). */
  secrets?: () => Promise<string[]>;
  /** The Honcho server the plugin looks after (server.*). */
  server?: ServerService;
  /** Q68: the server's models screen (lib/server/models-service.ts). */
  serverModels?: import("./server/models-service.js").ServerModelsService;
}

// Output schemas only carry the types (handlers return JSON-safe values). Inputs are real zod schemas.
function typed<T>(): StandardSchemaV1<T, T> {
  return { "~standard": { version: 1, vendor: "honcho", validate: (value) => ({ value: value as T }) } };
}
const text = (max = 2_000) => z.string().min(1).max(max);
const empty = z.preprocess((value) => value ?? {}, z.object({}).loose());
const machine = z.object({ machineId: text(200).optional() });
const privacyList = z.array(z.string().max(100_000)).max(5_000).optional();
const group = z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/);
export const rpcInputs = {
  "groups.list": empty,
  "groups.get": z.object({ group }),
  "groups.search": z.object({ group, query: text() }),
  "groups.ask": z.object({ group, query: text() }),
  "groups.pause": z.object({ group, paused: z.boolean() }),
  "groups.forgetPreview": z.object({ group }),
  "groups.forget": z.object({ group, confirmation: text(200), token: text(200) }),
  "learning.get": empty,
  "learning.consolidate": empty,
  "thread.summary": z.object({ threadId: text(200) }),
  "keys.get": empty,
  "keys.replace": z.object({ apiKey: z.string().trim().min(1).max(16_000).nullable() }),
  "keys.mint": z.object({ label: text(100), workspace: z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/), peer: text(200).optional(), session: text(200).optional(), scope: z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/).optional(), expiresAt: text(100).optional(), adminKey: text(16_000).optional() }),
  "thread.status": z.object({ threadId: text(200) }),
  "thread.context": z.object({ threadId: text(200) }),
  "pause.set": z.object({ kind: z.enum(["thread", "project"]), id: text(2_000), paused: z.boolean() }),
  "pause.list": empty,
  "health": empty,
  "capture.flush": empty,
  "activity.list": z.object({
    limit: z.number().int().min(1).max(1_000).optional(), threadId: text(200).optional(),
    kinds: z.array(z.enum(["upload", "recall", "tool", "delete", "backfill", "harness", "failure"])).max(7).optional(),
  }),
  "conclusions.list": z.object({ query: z.string().max(2_000).optional(), scope: z.string().max(200).optional(), limit: z.number().int().min(1).max(1_000).optional() }),
  "conclusions.delete": z.object({ id: text(200) }),
  "conclusions.confirm": z.object({ id: text(200) }),
  "conclusions.remove": z.object({ ids: z.array(text(200)).min(1).max(10) }),
  "conclusions.undo": z.object({ undoToken: text(200) }),
  "conclusions.edit": z.object({ id: text(200), content: z.string().trim().min(1).max(2_000) }),
  "peers.list": empty,
  "peers.rename": z.object({ providerId: text(200), peer: z.string().max(200) }),
  "privacy.get": empty,
  "privacy.set": z.object({
    // Generous bounds only: the handler reports every over-limit entry with its index.
    denyRemotes: privacyList, denyPaths: privacyList, patterns: privacyList,
    deleteOnDelete: z.boolean().optional(), purgeConclusionsOnDelete: z.boolean().optional(),
  }),
  "privacy.test": z.object({ text: z.string().max(200_000) }),
  "connection.get": empty,
  "connection.test": empty,
  "harness.state": machine,
  "harness.connect": machine,
  "harness.handOver": machine,
  "harness.undo": z.object({ machineId: text(200).optional(), step: z.enum(["connect", "handOver"]).optional() }),
  "backfill.dryRun": z.object({ projectId: text(200).optional(), since: z.string().max(100).optional() }),
  "backfill.start": z.object({ projectId: text(200).optional(), since: z.string().max(100).optional() }),
  "backfill.progress": empty,
  "backfill.stop": empty,
  "recall.injections": z.object({ threadId: text(200), since: z.number().finite().optional() }),
  "settings.get": empty,
  "settings.set": z.object({ key: z.enum(SETTING_KEYS as [SettingKey, ...SettingKey[]]), value: z.union([z.string().max(16_000), z.number().finite(), z.boolean()]) }),
  "settings.reset": z.object({ key: z.enum(SETTING_KEYS as [SettingKey, ...SettingKey[]]) }),
  "labels.get": z.object({ threadIds: z.array(text(200)).max(200).optional(), projectIds: z.array(text(200)).max(200).optional() }),
  "server.get": empty,
  "server.probe": empty,
  "server.logs": z.object({ role: z.enum(["api", "deriver", "embeddings", "mcp", "database", "cache", "health", "update", "other"]), lines: z.number().int().min(1).max(500).optional() }),
  // The handler's own zod schema checks `input`; it never holds a secret value.
  "server.plan": z.object({ kind: z.enum(["upgrade", "restart", "backup", "restore", "models", "rotate-keys", "bootstrap", "migrate", "migrate-rollback"]), input: z.unknown().optional(), target: z.string().max(300).optional() }),
  "server.confirm": z.object({ planId: text(200), typed: z.string().max(500).optional() }),
  "server.run": z.object({ planId: text(200) }),
  "server.cancel": z.object({ planId: text(200) }),
  "server.backups": empty,
  "server.useNew": z.object({ planId: text(200) }),
  "server.models.get": empty,
  "server.models.requestKey": z.object({ name: z.string().regex(/^[A-Z][A-Z0-9_]{0,100}_API_KEY$/) }),
  "server.models.keyStatus": z.object({ names: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,100}_API_KEY$/)).max(20) }),
} satisfies Record<keyof RpcMethods, z.ZodType>;

/** Validates one method's input; failures become a clean refusal that never echoes the value. */
export function parseInput<K extends keyof RpcMethods>(name: K, input: unknown): RpcMethods[K][0] {
  const result = rpcInputs[name].safeParse(input);
  if (!result.success) {
    const where = result.error.issues[0]?.path.join(".");
    throw new experimental_PluginRpcRefusal({ code: "invalid", message: `Invalid input for ${name}${where ? `: ${where}` : ""}.` });
  }
  return result.data as RpcMethods[K][0];
}
type Entry<K extends keyof RpcMethods> = { input: StandardSchemaV1<RpcMethods[K][0], RpcMethods[K][0]>; output: StandardSchemaV1<RpcMethods[K][1], RpcMethods[K][1]> };
const method = <K extends keyof RpcMethods>(name: K): Entry<K> => ({ input: rpcInputs[name] as unknown as Entry<K>["input"], output: typed<RpcMethods[K][1]>() });

export const rpcContract = defineRpcContract({
  "groups.list": method("groups.list"),
  "groups.get": method("groups.get"),
  "groups.search": method("groups.search"),
  "groups.ask": method("groups.ask"),
  "groups.pause": method("groups.pause"),
  "groups.forgetPreview": method("groups.forgetPreview"),
  "groups.forget": method("groups.forget"),
  "learning.get": method("learning.get"),
  "learning.consolidate": method("learning.consolidate"),
  "thread.summary": method("thread.summary"),
  "keys.get": method("keys.get"),
  "keys.replace": method("keys.replace"),
  "keys.mint": method("keys.mint"),
  "thread.status": method("thread.status"),
  "thread.context": method("thread.context"),
  "pause.set": method("pause.set"),
  "pause.list": method("pause.list"),
  "health": method("health"),
  "capture.flush": method("capture.flush"),
  "activity.list": method("activity.list"),
  "conclusions.list": method("conclusions.list"),
  "conclusions.delete": method("conclusions.delete"),
  "conclusions.confirm": method("conclusions.confirm"),
  "conclusions.remove": method("conclusions.remove"),
  "conclusions.undo": method("conclusions.undo"),
  "conclusions.edit": method("conclusions.edit"),
  "peers.list": method("peers.list"),
  "peers.rename": method("peers.rename"),
  "privacy.get": method("privacy.get"),
  "privacy.set": method("privacy.set"),
  "privacy.test": method("privacy.test"),
  "connection.get": method("connection.get"),
  "connection.test": method("connection.test"),
  "harness.state": method("harness.state"),
  "harness.connect": method("harness.connect"),
  "harness.handOver": method("harness.handOver"),
  "harness.undo": method("harness.undo"),
  "backfill.dryRun": method("backfill.dryRun"),
  "backfill.start": method("backfill.start"),
  "backfill.progress": method("backfill.progress"),
  "backfill.stop": method("backfill.stop"),
  "recall.injections": method("recall.injections"),
  "settings.get": method("settings.get"),
  "settings.set": method("settings.set"),
  "settings.reset": method("settings.reset"),
  "labels.get": method("labels.get"),
  "server.get": method("server.get"),
  "server.probe": method("server.probe"),
  "server.logs": method("server.logs"),
  "server.plan": method("server.plan"),
  "server.confirm": method("server.confirm"),
  "server.run": method("server.run"),
  "server.cancel": method("server.cancel"),
  "server.backups": method("server.backups"),
  "server.useNew": method("server.useNew"),
  "server.models.get": method("server.models.get"),
  "server.models.requestKey": method("server.models.requestKey"),
  "server.models.keyStatus": method("server.models.keyStatus"),
});

// ---------- peers ----------

const PEERS_KEY = "ui.peers";
interface PeerStore { renames: Record<string, string>; firstSeen: Record<string, number> }
type Kv = BbPluginApi["storage"]["kv"];

async function readPeers(kv: Kv): Promise<PeerStore> {
  const stored = await kv.get<Partial<PeerStore>>(PEERS_KEY);
  return { renames: { ...(stored?.renames ?? {}) }, firstSeen: { ...(stored?.firstSeen ?? {}) } };
}

/** The ai peer for a provider: a rename wins, then the built-in alias, then the id itself. */
export async function resolvePeer(kv: Kv, providerId: string): Promise<string> {
  return (await readPeers(kv)).renames[providerId] ?? PROVIDER_PEERS[providerId as keyof typeof PROVIDER_PEERS] ?? providerId;
}

/** Called by capture the first time a provider shows up, so the peers tab can say since when. */
export async function recordProviderSeen(kv: Kv, providerId: string, now = Date.now()): Promise<void> {
  const store = await readPeers(kv);
  if (store.firstSeen[providerId] !== undefined) return;
  store.firstSeen[providerId] = now;
  await kv.set(PEERS_KEY, store);
}

export async function listPeers(kv: Kv): Promise<RpcMethods["peers.list"][1]> {
  const store = await readPeers(kv);
  const ids = [...new Set([...Object.keys(PROVIDER_PEERS), ...Object.keys(store.renames), ...Object.keys(store.firstSeen)])];
  return ids.map((providerId) => ({
    providerId,
    peer: store.renames[providerId] ?? PROVIDER_PEERS[providerId as keyof typeof PROVIDER_PEERS] ?? providerId,
    firstSeen: store.firstSeen[providerId] ?? null,
  }));
}

// ---------- privacy ----------

const PRIVACY_KEY = "ui.privacy";
export const PRIVACY_DEFAULTS: PrivacySettings = {
  denyRemotes: [], denyPaths: [], patterns: [], deleteOnDelete: true, purgeConclusionsOnDelete: true,
};

export async function readPrivacy(kv: Kv): Promise<PrivacySettings> {
  const stored = await kv.get<Partial<PrivacySettings>>(PRIVACY_KEY);
  return { ...PRIVACY_DEFAULTS, ...(stored ?? {}) };
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? [...new Set(value.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean))] : [];

/** Run-time compile for privacy.test: anything saved before the safety check existed is skipped. */
function compilePatterns(patterns: readonly string[]): RegExp[] {
  return patterns.flatMap((source) => {
    try { return unsafePattern(source) === null ? [new RegExp(source)] : []; }
    catch { return []; }
  });
}

/** One problem with one line of a privacy field (`index` -1: the whole list). */
export interface PrivacyIssue { field: "denyRemotes" | "denyPaths" | "patterns"; index: number; message: string }

/** Checks every list field of a privacy.set patch and returns all the problems together. */
export function privacyIssues(patch: { denyRemotes?: string[]; denyPaths?: string[]; patterns?: string[] }): PrivacyIssue[] {
  const issues: PrivacyIssue[] = [];
  const list = (field: PrivacyIssue["field"], entries: string[] | undefined, check: (entry: string) => string | null) => {
    if (!entries) return;
    if (entries.length > DENY_LIST_MAX) issues.push({ field, index: -1, message: `At most ${DENY_LIST_MAX} entries; this list has ${entries.length}.` });
    entries.forEach((entry, index) => {
      if (entry.length > (field === "patterns" ? 500 : DENY_ENTRY_MAX)) { issues.push({ field, index, message: `Longer than ${field === "patterns" ? 500 : DENY_ENTRY_MAX} characters.` }); return; }
      const message = check(entry);
      if (message) issues.push({ field, index, message });
    });
  };
  list("denyRemotes", patch.denyRemotes, (e) => denyEntryProblem(e, "remote"));
  list("denyPaths", patch.denyPaths, (e) => denyEntryProblem(e, "path"));
  list("patterns", patch.patterns, (source) => {
    if (!source.trim()) return null; // blank lines are dropped
    try { new RegExp(source); } catch { return "Not a valid regular expression."; }
    return unsafePattern(source);
  });
  return issues;
}

// ---------- connection ----------

const PROBE_TTL_MS = 60_000;
export const PROBE_TIMEOUT_MS = 3_000;
const keyHash = (key: string) => createHash("sha256").update(key).digest("hex");

export function registerRpc(bb: BbPluginApi, services: Services): () => void {
  const { capture, recall, harness, backfill, deps, secrets } = services;
  const kv = bb.storage.kv;
  const keys = createKeyService(bb, deps, services.settings);
  const groups = createGroupService(bb, deps, secrets, async () => compilePatterns((await readPrivacy(kv)).patterns), (group, ids) => { capture.groupForgotten?.(group); recall.forgetConclusions?.(ids); });
  const settingsService = services.settings ? createSettingsService({
    settings: services.settings, config: () => deps.config(), isCloud: () => deps.isCloud(),
    replaceKey: (apiKey) => keys.replace(apiKey), configPath: services.configPath,
  }) : null;
  const serverOrRefuse = (): ServerService => services.server ?? (() => { throw new experimental_PluginRpcRefusal({ code: "invalid", message: "Server management is unavailable." }); })();
  /** The server slice's plain-words refusals (expired plan, wrong confirmation, unreachable) reach the page as they are. */
  const onServer = async <T>(fn: (server: ServerService) => Promise<T>): Promise<T> => {
    const server = serverOrRefuse();
    try { return await fn(server); }
    catch (error) {
      if (error instanceof Error && (error.name === "ChangeRefused" || error.name === "ServerScriptError")) throw new experimental_PluginRpcRefusal({ code: "invalid", message: error.message });
      throw error;
    }
  };
  /** The models screen refuses in plain words; its errors never carry server output. */
  const onModels = async <T>(fn: (m: NonNullable<Services["serverModels"]>) => Promise<T>): Promise<T> => {
    if (!services.serverModels) throw new experimental_PluginRpcRefusal({ code: "invalid", message: "Server management isn't set up." });
    try { return await fn(services.serverModels); }
    catch (error) { throw new experimental_PluginRpcRefusal({ code: "invalid", message: error instanceof Error ? error.message : "The server step failed." }); }
  };
  const settingsOrRefuse = () => settingsService ?? (() => { throw new experimental_PluginRpcRefusal({ code: "invalid", message: "Settings are unavailable." }); })();
  const ok = { ok: true } as const;
  /** The recall service's refusals (too late to undo, nothing to remove) reach the page as plain messages. */
  const removal = async <T>(fn: () => Promise<T>): Promise<T> => {
    try { return await fn(); }
    catch (error) {
      if (error instanceof Error && error.name === "RemovalRefused") throw new experimental_PluginRpcRefusal({ code: "invalid", message: error.message });
      throw error;
    }
  };
  /** Tells open pages that durable state changed; they refetch over rpc. */
  const changed = (what: string) => { try { bb.realtime.publish("changed", { what }); } catch { /* best effort */ } };

  let probe: { at: number; id: string; level: ConnectionView["keyLevel"] } | null = null;
  /** Cache identity: the probe result is only valid for this exact url, key and workspace. */
  const probeId = (config: { baseUrl: string; apiKey: string; workspace: string }) => JSON.stringify([config.baseUrl, keyHash(config.apiKey), config.workspace]);
  async function runProbe(): Promise<ConnectionView["keyLevel"]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"unknown">((resolve) => { timer = setTimeout(() => resolve("unknown"), PROBE_TIMEOUT_MS); });
    try {
      return await Promise.race([(async () => (await deps.client()).probeKeyLevel())().catch(() => "unknown" as const), timeout]);
    } finally { clearTimeout(timer); }
  }
  async function keyLevel(config: { baseUrl: string; apiKey: string; workspace: string }, force = false): Promise<ConnectionView["keyLevel"]> {
    const id = probeId(config);
    if (!force && probe && probe.id === id && Date.now() - probe.at < PROBE_TTL_MS) return probe.level;
    const level = await runProbe();
    probe = { at: Date.now(), id, level };
    return level;
  }

  // The host validates too, but handlers must not trust their caller (tests and internal calls bypass it).
  const handlers = {
    "groups.list": () => groups.list(),
    "groups.get": ({ group }) => groups.get(group),
    "groups.search": ({ group, query }) => groups.search(group, query),
    "groups.ask": ({ group, query }) => groups.ask(group, query),
    "groups.pause": async ({ group, paused }) => { const result = await groups.pause(group, paused); changed("pause"); return result; },
    "groups.forgetPreview": ({ group }) => groups.preview(group),
    "groups.forget": async ({ group, confirmation, token }) => { await backfill.stop(); const result = await groups.forget(group, confirmation, token); changed("groups"); return result; },
    "learning.get": async () => {
      const client = await deps.client();
      const { config } = await deps.config();
      const [queue, dreams] = await Promise.all([client.queueStatus(), client.listDreams(config.peerName)]);
      const last = dreams.items[0];
      return { pending: queue.pending_work_units, inProgress: queue.in_progress_work_units, lastRun: last ? { status: last.status, at: last.finished_at ?? last.started_at } : null };
    },
    "learning.consolidate": async () => { await (await deps.client()).scheduleDream((await deps.config()).config.peerName); changed("learning"); return ok; },
    "thread.summary": async ({ threadId }) => {
      const summary = await (await deps.client()).sessionSummaries(threadId);
      const latest = summary.short_summary ?? summary.long_summary;
      const { keys: deny } = await deps.config();
      return { content: latest ? redact(latest.content, { deny: [...deny, ...(await secrets?.() ?? [])], patterns: compilePatterns((await readPrivacy(kv)).patterns) }).text : null, at: latest?.created_at ?? null };
    },
    "keys.get": () => keys.view(),
    "keys.replace": async ({ apiKey }) => { const result = await keys.replace(apiKey); probe = null; changed("keys"); return result; },
    "keys.mint": async (input) => { const result = await keys.mint(input); changed("keys"); return result; },
    "thread.status": ({ threadId }) => capture.threadStatus(threadId),
    "thread.context": ({ threadId }) => recall.threadContext(threadId),
    "pause.set": async ({ kind, id, paused }) => { await capture.setPaused({ kind, id }, paused); changed("pause"); return ok; },
    "pause.list": () => capture.pauses(),
    "health": () => capture.health(),
    // Started, not awaited: a flush can run for as long as the uploads take. Each upload signals on its own.
    "capture.flush": () => { void capture.flushNow().catch(() => undefined); return ok; },
    "activity.list": (input) => deps.activity.list(input),
    "conclusions.list": (input) => recall.conclusions(input),
    // Q59: every removal from the page waits 10 s for Undo; delete is kept for older callers.
    "conclusions.delete": async ({ id }) => { await removal(() => recall.removeConclusions([id])); changed("conclusions"); return ok; },
    "conclusions.confirm": async ({ id }) => { await recall.confirmConclusion(id); changed("conclusions"); return ok; },
    "conclusions.remove": async ({ ids }) => { const ticket = await removal(() => recall.removeConclusions(ids)); changed("conclusions"); return ticket; },
    "conclusions.undo": async ({ undoToken }) => { await removal(() => recall.undoRemoval(undoToken)); changed("conclusions"); return ok; },
    "conclusions.edit": async ({ id, content }) => { const ticket = await removal(() => recall.editConclusion(id, content)); changed("conclusions"); return ticket; },

    "peers.list": () => listPeers(kv),
    "peers.rename": async ({ providerId, peer }) => {
      const name = peer.trim();
      if (!providerId.trim() || !/^[a-zA-Z0-9_-]{1,200}$/.test(name)) {
        throw new experimental_PluginRpcRefusal({ code: "invalid", message: "Peer ids use letters, digits, - and _." });
      }
      // An agent peer named like the user would count agent messages as the user's and stop user modelling.
      if (name === (await deps.config()).config.peerName) {
        throw new experimental_PluginRpcRefusal({ code: "invalid", message: "That is the user peer; pick a different name." });
      }
      const store = await readPeers(kv);
      store.renames[providerId] = name;
      store.firstSeen[providerId] ??= Date.now();
      await kv.set(PEERS_KEY, store);
      changed("peers");
      return ok;
    },

    "privacy.get": () => readPrivacy(kv),
    "privacy.set": async (patch) => {
      // Validate every field first and save nothing unless all of them pass.
      const issues = privacyIssues(patch);
      if (issues.length) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: `Privacy settings not saved: ${issues.map((i) => `${i.field}${i.index >= 0 ? ` line ${i.index + 1}` : ""}: ${i.message}`).join(" ")}`,
          issues: issues.map((i) => ({ message: i.message, path: i.index >= 0 ? [i.field, i.index] : [i.field] })),
        });
      }
      const next = await readPrivacy(kv);
      if (patch.denyRemotes) next.denyRemotes = strings(patch.denyRemotes);
      if (patch.denyPaths) next.denyPaths = strings(patch.denyPaths);
      if (patch.patterns) { next.patterns = strings(patch.patterns); }
      if (typeof patch.deleteOnDelete === "boolean") next.deleteOnDelete = patch.deleteOnDelete;
      if (typeof patch.purgeConclusionsOnDelete === "boolean") next.purgeConclusionsOnDelete = patch.purgeConclusionsOnDelete;
      await kv.set(PRIVACY_KEY, next);
      capture.privacyChanged?.();
      changed("privacy");
      return next;
    },
    "privacy.test": async ({ text }) => {
      const privacy = await readPrivacy(kv);
      const { keys } = await deps.config();
      return redact(text, { deny: [...keys, ...((await secrets?.()) ?? [])], patterns: compilePatterns(privacy.patterns) });
    },

    "connection.get": async (): Promise<ConnectionView> => {
      const { config, warnings } = await deps.config();
      return {
        preset: (await deps.isCloud()) ? "cloud" : "self-hosted",
        baseUrl: config.baseUrl,
        workspace: config.workspace,
        peerName: config.peerName,
        keySource: !config.apiKey ? "none" : warnings.some((w) => w.startsWith("bb apiKey")) ? "bb-secret" : "config-file",
        keyLevel: config.apiKey ? await keyLevel(config) : "unknown",
        warnings,
      };
    },
    "connection.test": async () => {
      const started = Date.now();
      try {
        const { config } = await deps.config();
        const level = await (await deps.client()).probeKeyLevel();
        probe = { at: Date.now(), id: probeId(config), level };
        return { ok: true, latencyMs: Date.now() - started };
      } catch (error) {
        const kind = (error as { kind?: string }).kind;
        return { ok: false, latencyMs: null, error: kind === "auth" ? "key rejected" : kind === "offline" ? "unreachable" : "request failed" };
      }
    },

    "harness.state": ({ machineId }) => harness.state(machineId),
    "harness.connect": async ({ machineId }) => { const s = await harness.connect(machineId); changed("harness"); return s; },
    "harness.handOver": async ({ machineId }) => { const s = await harness.handOver(machineId); changed("harness"); return s; },
    "harness.undo": async ({ machineId, step }) => {
      if (step !== undefined && step !== "connect" && step !== "handOver") throw new experimental_PluginRpcRefusal({ code: "invalid", message: "step is connect or handOver." });
      const s = await harness.undo(machineId, step); changed("harness"); return s;
    },

    "backfill.dryRun": (input) => backfill.dryRun(input),
    "backfill.start": async (input) => { await backfill.start(input); changed("backfill"); return ok; },
    "backfill.progress": () => backfill.progress(),
    "backfill.stop": async () => { await backfill.stop(); changed("backfill"); return ok; },
    "recall.injections": ({ threadId, since }) => recall.injections({ threadId, since }),
    "settings.get": () => settingsOrRefuse().list(),
    "settings.set": async ({ key, value }) => { const result = await settingsOrRefuse().set(key, value); probe = null; changed("settings"); if (key === "serverSsh") changed("server"); return result; },
    "settings.reset": async ({ key }) => { const result = await settingsOrRefuse().reset(key); probe = null; changed("settings"); if (key === "serverSsh") changed("server"); return result; },
    "labels.get": async ({ threadIds = [], projectIds = [] }) => {
      const pick = async (ids: string[], read: (id: string) => Promise<string | null | undefined>) => {
        const out: Record<string, string | null> = {};
        await Promise.all([...new Set(ids)].map(async (id) => { out[id] = (await read(id).catch(() => null))?.trim() || null; }));
        return out;
      };
      return {
        threads: await pick(threadIds, async (threadId) => (await bb.sdk.threads.get({ threadId }))?.title),
        projects: await pick(projectIds, async (projectId) => (await bb.sdk.projects.get({ projectId }))?.name),
      };
    },
    "server.get": () => onServer(server => server.get()),
    "server.probe": () => onServer(server => server.probe()),
    "server.logs": ({ role, lines }) => onServer(server => server.logs(role, lines ?? 200)),
    "server.plan": ({ kind, input, target }) => onServer(server => server.plan(kind, input, target)),
    "server.confirm": ({ planId, typed }) => onServer(server => server.confirm(planId, typed)),
    "server.run": ({ planId }) => onServer(server => server.run(planId)),
    "server.cancel": ({ planId }) => onServer(server => server.cancel(planId)),
    "server.backups": () => onServer(server => server.backups()),
    "server.useNew": async ({ planId }) => { const result = await onServer(server => server.useNew(planId)); probe = null; changed("settings"); return result; },
    "server.models.get": () => onModels((m) => m.get()),
    "server.models.requestKey": ({ name }) => onModels((m) => m.requestKey(name)),
    "server.models.keyStatus": ({ names }) => onModels((m) => m.keyStatus(names)),
  } satisfies { [K in keyof RpcMethods]: (input: RpcMethods[K][0]) => RpcMethods[K][1] | Promise<RpcMethods[K][1]> };
  const validated = Object.fromEntries(Object.entries(handlers).map(([name, fn]) => [
    name, async (input: unknown) => (fn as (i: unknown) => unknown)(parseInput(name as keyof RpcMethods, input)),
  ])) as unknown as typeof handlers;
  bb.rpc.register(rpcContract, validated);

  // Realtime: one signal per activity entry. Health and the affected thread's status travel in
  // their own signals ("health", "thread") with the value itself, so open views never poll for
  // them. Signals are ephemeral; the UI refetches when the socket reconnects or the window returns.
  const push = createStatusPush(bb, capture);
  const unsubscribe = deps.activity.subscribe((entry) => {
    try { bb.realtime.publish("activity", { id: entry.id, kind: entry.kind as ActivityKind, threadId: entry.threadId ?? null }); }
    catch { /* a failed signal must never break the writer */ }
    push.touch(entry.threadId ?? null);
  });
  const stop = () => { unsubscribe(); push.stop(); };
  bb.onDispose(stop);
  return stop;
}

/** Coalesces pushes: a burst of activity becomes one health and one status signal per thread. */
export const PUSH_DEBOUNCE_MS = 1_000;
/** Health and in-progress thread statuses also change without activity (an item going stale), so they're rechecked locally this often. Nothing is sent unless a value changed. */
export const PUSH_RECHECK_MS = 60_000;

export function createStatusPush(bb: BbPluginApi, capture: Pick<CaptureService, "health" | "threadStatus">, timers = { setTimeout, clearTimeout, setInterval, clearInterval }) {
  const dirty = new Set<string>();
  const sent = new Map<string, string>();
  let lastHealth = "";
  let timer: ReturnType<typeof setTimeout> | null = null;
  const publish = (channel: string, value: unknown) => { try { bb.realtime.publish(channel, value as never); } catch { /* best effort */ } };
  const flush = async () => {
    timer = null;
    const ids = [...dirty];
    dirty.clear();
    try {
      const health = await capture.health();
      const json = JSON.stringify(health);
      if (json !== lastHealth) { lastHealth = json; publish("health", health); }
    } catch { /* the next touch retries */ }
    for (const id of ids) {
      try {
        const status = await capture.threadStatus(id);
        const json = JSON.stringify(status);
        if (sent.get(id) === json) continue;
        sent.delete(id);
        sent.set(id, json);
        if (sent.size > 500) sent.delete(sent.keys().next().value!);
        publish("thread", status);
      } catch { /* the next touch retries */ }
    }
  };
  const touch = (threadId: string | null) => {
    if (threadId) dirty.add(threadId);
    if (timer === null) timer = timers.setTimeout(() => void flush(), PUSH_DEBOUNCE_MS);
  };
  // Recheck health and every thread last seen mid-save, locally; publishes only changes.
  const recheck = timers.setInterval(() => {
    for (const [id, json] of sent) if (/"state":"(saving|offline)"/.test(json)) dirty.add(id);
    touch(null);
  }, PUSH_RECHECK_MS);
  return {
    touch,
    stop() { if (timer !== null) timers.clearTimeout(timer); timers.clearInterval(recheck); timer = null; },
  };
}
