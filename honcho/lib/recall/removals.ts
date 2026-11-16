import { randomUUID } from "node:crypto";
import type { Outbox } from "../outbox.js";

/** How long a removal waits for Undo before it leaves bb (Q59). Honcho v3 deletes are permanent. */
export const UNDO_WINDOW_MS = 10_000;
export const MAX_REMOVE = 10;
/** A claim older than this belonged to a generation that died mid-delete; the next one retries it. */
const CLAIM_TTL_MS = 60_000;
const RETRY_MS = 30_000;

export interface RemovalQueueDeps {
  outbox: Outbox;
  /** The permanent delete of one conclusion (recall's delete path, without activity). Throws on failure. */
  deleteOne(id: string): Promise<void>;
  /** After a run deleted something: record activity and refresh memory once. */
  deleted(ids: string[]): Promise<void> | void;
  failed?(id: string, error: unknown): void;
  now?: () => number;
}

export interface RemovalQueue {
  /** Hides `ids` now and deletes them after the undo window. `replacedBy`: an edit's new conclusion. */
  queue(ids: readonly string[], replacedBy?: string | null): { undoToken: string; dueAt: number; queued: string[] };
  /** Cancels a token. false when unknown or too late (a delete already started). An edit's undo
   * queues its new conclusion for removal at once instead. */
  undo(token: string): boolean;
  hidden(): Set<string>;
  /** Startup recovery: deletes rows already due (the plugin was down past their time), arms the timer. */
  start(): void;
  stop(): void;
  /** Runs everything due now; resolves when that run is done (tests, start). */
  runDue(): Promise<void>;
}

export function createRemovalQueue(deps: RemovalQueueDeps): RemovalQueue {
  const now = deps.now ?? (() => Date.now());
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let running: Promise<void> | null = null;
  let again = false;

  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (stopped) return;
    let next: number | null;
    try { next = deps.outbox.nextRemovalAt(); } catch { return; }
    if (next === null) return;
    timer = setTimeout(() => { timer = null; void runDue(); }, Math.max(0, next - now()));
    timer.unref?.();
  };

  async function once(): Promise<void> {
    const done: string[] = [];
    for (const row of deps.outbox.dueRemovals(now())) {
      if (stopped) break;
      if (!deps.outbox.claimRemoval(row.id, now(), CLAIM_TTL_MS)) continue;
      try {
        await deps.deleteOne(row.id);
        deps.outbox.finishRemoval(row.id);
        done.push(row.id);
      } catch (error) {
        deps.outbox.releaseRemoval(row.id, now() + RETRY_MS);
        deps.failed?.(row.id, error);
      }
    }
    if (done.length) await deps.deleted(done);
  }

  function runDue(): Promise<void> {
    if (running) { again = true; return running; }
    const run: Promise<void> = (async () => {
      try {
        do { again = false; await once(); } while (again && !stopped);
      } finally { running = null; arm(); }
    })();
    running = run.catch(() => undefined);
    return running;
  }

  return {
    queue(ids, replacedBy = null) {
      const undoToken = randomUUID();
      const dueAt = now() + UNDO_WINDOW_MS;
      const queued = deps.outbox.queueRemovals(ids, undoToken, dueAt, replacedBy, now());
      arm();
      return { undoToken, dueAt, queued };
    },
    undo(token) {
      const rows = deps.outbox.cancelRemovals(token);
      if (!rows.length) return false;
      const replacements = [...new Set(rows.flatMap(r => r.replacedBy ? [r.replacedBy] : []))];
      // The edit's corrected conclusion goes instead, through the queue (hidden at once, crash-safe), with no undo of its own.
      if (replacements.length) {
        deps.outbox.queueRemovals(replacements, randomUUID(), now(), null, now());
        void runDue();
      } else arm();
      return true;
    },
    hidden() {
      try { return deps.outbox.pendingRemovalIds(); } catch { return new Set(); }
    },
    start() { stopped = false; void runDue(); },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    runDue,
  };
}
