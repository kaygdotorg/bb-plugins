import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { createFakePluginHost, makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { Outbox } from "../../lib/outbox";
import { createRemovalQueue, UNDO_WINDOW_MS } from "../../lib/recall/removals";
import { setup, seedConclusion, type SetupOptions } from "./harness";

// ---------- the queue on its own, with a fake clock ----------

describe("removal queue", () => {
  const dbs: Database.Database[] = [];
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); for (const db of dbs.splice(0)) db.close(); });
  const make = (opts: { fail?: Set<string>; db?: Database.Database } = {}) => {
    const db = opts.db ?? new Database(":memory:");
    if (!opts.db) dbs.push(db);
    const outbox = new Outbox(db);
    const deleted: string[] = [];
    const batches: string[][] = [];
    const queue = createRemovalQueue({
      outbox,
      deleteOne: async id => { if (opts.fail?.has(id)) throw new Error("offline"); deleted.push(id); },
      deleted: ids => { batches.push(ids); },
    });
    return { db, outbox, queue, deleted, batches };
  };

  it("hides at once and deletes only once the 10 s window has passed", async () => {
    const q = make();
    const ticket = q.queue.queue(["c1", "c2"]);
    expect(ticket.dueAt).toBe(1_000_000 + UNDO_WINDOW_MS);
    expect([...q.queue.hidden()].sort()).toEqual(["c1", "c2"]);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(q.deleted).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(q.deleted.sort()).toEqual(["c1", "c2"]);
    expect(q.batches).toHaveLength(1);
    expect(q.queue.hidden().size).toBe(0);
  });

  it("undo cancels before the deadline; a second undo, or one after the delete, is refused", async () => {
    const q = make();
    const { undoToken } = q.queue.queue(["c1"]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(q.queue.undo(undoToken)).toBe(true);
    expect(q.queue.hidden().size).toBe(0);
    expect(q.queue.undo(undoToken)).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(q.deleted).toEqual([]);
    const late = q.queue.queue(["c2"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(q.deleted).toEqual(["c2"]);
    expect(q.queue.undo(late.undoToken)).toBe(false);
  });

  it("undo is refused once a generation claimed the delete", () => {
    const q = make();
    const { undoToken } = q.queue.queue(["c1"]);
    expect(q.outbox.claimRemoval("c1", Date.now() + UNDO_WINDOW_MS, 60_000)).toBe(true);
    expect(q.queue.undo(undoToken)).toBe(false);
    expect(q.queue.hidden().has("c1")).toBe(true);
  });

  it("an edit's undo removes the corrected one at once and keeps the old", async () => {
    const q = make();
    const { undoToken } = q.queue.queue(["old"], "new");
    expect(q.queue.hidden().has("new")).toBe(false);
    expect(q.queue.undo(undoToken)).toBe(true);
    expect(q.queue.hidden().has("new")).toBe(true);
    expect(q.queue.hidden().has("old")).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(q.deleted).toEqual(["new"]);
  });

  it("an id already waiting is not queued twice", () => {
    const q = make();
    q.queue.queue(["c1"]);
    expect(q.queue.queue(["c1", "c2"]).queued).toEqual(["c2"]);
  });

  it("startup recovery: rows due while the plugin was down are deleted at start, later ones on time", async () => {
    const db = new Database(":memory:");
    dbs.push(db);
    const before = make({ db });
    before.queue.queue(["past"]);
    vi.setSystemTime(1_000_000 + 5_000);
    before.queue.queue(["future"]);
    before.queue.stop(); // the old generation goes away with both pending
    vi.setSystemTime(1_000_000 + 12_000);
    const after = make({ db });
    after.queue.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(after.deleted).toEqual(["past"]);
    expect(after.queue.hidden().has("future")).toBe(true);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(after.deleted).toEqual(["past", "future"]);
    expect(before.deleted).toEqual([]);
  });

  it("startup recovery also retries a delete a dead generation had claimed", async () => {
    const q = make();
    q.queue.queue(["c1"]);
    expect(q.outbox.claimRemoval("c1", Date.now() + UNDO_WINDOW_MS, 60_000)).toBe(true);
    q.queue.stop();
    vi.setSystemTime(Date.now() + UNDO_WINDOW_MS + 60_000);
    const next = make({ db: q.db });
    next.queue.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(next.deleted).toEqual(["c1"]);
  });

  it("a failed delete stays hidden and is retried", async () => {
    const fail = new Set(["c1"]);
    const q = make({ fail });
    q.queue.queue(["c1"]);
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
    expect(q.deleted).toEqual([]);
    expect(q.queue.hidden().has("c1")).toBe(true);
    fail.clear();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(q.deleted).toEqual(["c1"]);
  });

  it("stop() keeps rows pending for the next generation", async () => {
    const q = make();
    q.queue.queue(["c1"]);
    q.queue.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(q.deleted).toEqual([]);
    expect(q.outbox.pendingRemovals().map(r => r.id)).toEqual(["c1"]);
  });
});

// ---------- through the recall service, against the mock Honcho ----------

const testing = { createFakePluginHost, experimental_createHostEntryHarness };
type Setup = Awaited<ReturnType<typeof setup>>;
const open: Setup[] = [];
afterEach(async () => { vi.useRealTimers(); for (const s of open.splice(0)) { s.recall.stop(); await s.close(); } });
const make = async (opts: SetupOptions = {}) => { const s = await setup(testing, opts); open.push(s); return s; };
/** Moves the clock past the undo window (Date only; the mock server needs real timers) and runs the queue. */
const pastWindow = async (s: Setup) => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + UNDO_WINDOW_MS + 1 });
  await s.internals.removals.runDue();
};

describe("recall: remove, undo and edit", () => {
  it("hides pending ones from list and search, deletes after the window, and records activity", async () => {
    const s = await make();
    seedConclusion(s.mock, { id: "con_a", content: "alpha fact" });
    seedConclusion(s.mock, { id: "con_b", content: "beta fact" });
    const ticket = await s.recall.removeConclusions(["con_b"]);
    expect(ticket.undoToken).toBeTruthy();
    expect((await s.recall.conclusions({})).map(c => c.id)).toEqual(["con_a"]);
    expect((await s.recall.conclusions({ query: "beta" })).map(c => c.id)).toEqual([]);
    expect(s.mock.conclusions.map(c => c.id)).toEqual(["con_a", "con_b"]);
    await s.internals.removals.runDue(); // not due yet
    expect(s.mock.conclusions.map(c => c.id)).toEqual(["con_a", "con_b"]);
    await pastWindow(s);
    expect(s.mock.conclusions.map(c => c.id)).toEqual(["con_a"]);
    expect(s.activity.list({ kinds: ["delete"] })[0]).toMatchObject({ summary: "removed 1 memory" });
  });

  it("undo brings it back and nothing is deleted", async () => {
    const s = await make();
    seedConclusion(s.mock, { id: "con_a", content: "alpha fact" });
    const { undoToken } = await s.recall.removeConclusions(["con_a"]);
    await s.recall.undoRemoval(undoToken);
    expect((await s.recall.conclusions({})).map(c => c.id)).toEqual(["con_a"]);
    await pastWindow(s);
    expect(s.mock.conclusions.map(c => c.id)).toEqual(["con_a"]);
    await expect(s.recall.undoRemoval(undoToken)).rejects.toThrow(/Too late/);
  });

  it("refuses more than 10 ids, or none", async () => {
    const s = await make();
    await expect(s.recall.removeConclusions(Array.from({ length: 11 }, (_, n) => `c${n}`))).rejects.toThrow(/1 to 10/);
    await expect(s.recall.removeConclusions([])).rejects.toThrow(/1 to 10/);
  });

  it("hides a pending agent note from session memory and the thread card", async () => {
    const s = await make();
    const ctx = makePluginAgentConfigurationContext({
      thread: { id: "thr_main", parentThreadId: null, sourceThreadId: null },
      project: { name: "My Project" }, environment: { path: null }, provider: { id: "claude-code" },
    });
    await s.harness.behavior.resolveAgentConfiguration(ctx); // learns the scope
    await s.harness.behavior.callAgentTool("honcho_conclude", { content: "uses zsh" }, { threadId: "thr_main" });
    await s.internals.cache.refresh();
    expect((await s.harness.behavior.resolveAgentConfiguration(ctx)).instructions).toContain("[agent-written] uses zsh");
    const id = s.mock.conclusions.find(c => c.content === "uses zsh")!.id;
    // The session injection keeps the note as an item with its id, for "Wrong?" in the chat.
    const injected = await s.recall.injections({ threadId: "thr_main" });
    expect(injected.at(-1)!.items).toEqual([{ id, content: "uses zsh", date: null, sourceThreadId: null, sourceTitle: null }]);
    expect(injected.at(-1)!.card).not.toContain("[agent-written] uses zsh");
    await s.recall.removeConclusions([id]);
    expect((await s.harness.behavior.resolveAgentConfiguration(ctx)).instructions ?? "").not.toContain("uses zsh");
    const card = await s.recall.threadContext("thr_main");
    expect(card.fromThread.map(c => c.id)).not.toContain(id);
  });

  it("edit creates the corrected one (same peers, confirmed) before queueing the old", async () => {
    const s = await make();
    seedConclusion(s.mock, { id: "con_old", content: "lives in Berlin", session: "thr_x" });
    const order: string[] = [];
    const outbox = s.deps.outbox;
    const queueRemovals = outbox.queueRemovals.bind(outbox);
    outbox.queueRemovals = (...args) => { order.push(`queue ${args[0].join(",")}`); return queueRemovals(...args); };
    const create = s.client.createConclusions.bind(s.client);
    s.client.createConclusions = async (drafts) => { order.push("create"); return create(drafts); };
    const ticket = await s.recall.editConclusion("con_old", "lives in Hamburg");
    expect(order).toEqual(["create", "queue con_old"]);
    const created = s.mock.conclusions.find(c => c.id === ticket.id)!;
    expect(created).toMatchObject({ content: "lives in Hamburg", observer_id: "hermy", observed_id: "hermy" });
    expect(created.session_id).toBeUndefined();
    const list = await s.recall.conclusions({});
    expect(list.map(c => c.id)).toEqual([ticket.id]);
    expect(list[0]).toMatchObject({ origin: "confirmed", confirmed: true });
    await pastWindow(s);
    expect(s.mock.conclusions.map(c => c.id)).toEqual([ticket.id]);
  });

  it("undoing an edit removes the corrected one and keeps the old", async () => {
    const s = await make();
    seedConclusion(s.mock, { id: "con_old", content: "lives in Berlin" });
    const ticket = await s.recall.editConclusion("con_old", "lives in Hamburg");
    await s.recall.undoRemoval(ticket.undoToken);
    expect((await s.recall.conclusions({})).map(c => c.id)).toEqual(["con_old"]);
    await s.internals.removals.runDue();
    expect(s.mock.conclusions.map(c => c.id)).toEqual(["con_old"]);
  });

  it("a failed create leaves the old one untouched and queues nothing", async () => {
    const s = await make();
    seedConclusion(s.mock, { id: "con_old", content: "lives in Berlin" });
    s.client.createConclusions = async () => { throw new Error("offline"); };
    await expect(s.recall.editConclusion("con_old", "lives in Hamburg")).rejects.toThrow("offline");
    expect(s.deps.outbox.pendingRemovals()).toEqual([]);
    expect((await s.recall.conclusions({})).map(c => c.id)).toEqual(["con_old"]);
    await pastWindow(s);
    expect(s.mock.conclusions.map(c => c.id)).toEqual(["con_old"]);
  });

  it("edit refuses an unknown id or empty text without creating anything", async () => {
    const s = await make();
    await expect(s.recall.editConclusion("con_missing", "x")).rejects.toThrow(/Couldn't find/);
    seedConclusion(s.mock, { id: "con_old", content: "a" });
    await expect(s.recall.editConclusion("con_old", "   ")).rejects.toThrow(/Write the corrected/);
    expect(s.mock.conclusions.map(c => c.id)).toEqual(["con_old"]);
  });

  it("startup: run() deletes what came due while the plugin was down", async () => {
    const s = await make();
    seedConclusion(s.mock, { id: "con_a", content: "alpha" });
    s.deps.outbox.queueRemovals(["con_a"], "tok", Date.now() - 1);
    const stop = s.recall.start();
    await s.internals.removals.runDue();
    stop();
    expect(s.mock.conclusions).toEqual([]);
  });
});
