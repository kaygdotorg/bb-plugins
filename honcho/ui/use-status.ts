// One shared memory status for the page's whole plugin scope. The sidebar badge, the title bar and
// Home all read the same store. Health is pushed by the server ("health" signal) and never polled.
// The reads that reach the Honcho server run on slow schedules (PERIOD_MS), only while the window
// is visible and focused, and once on coming back if they went stale.
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { useRealtime, useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";
import { STALE_MS, activeInterval, isActive, onActive, useMemoryRpc, useNow, type ActivitySignal, type Rpc } from "./data";
import { EMPTY_SNAPSHOT, deriveStatus, type MemoryStatus, type Snapshot } from "./status";

/** How often the clock re-derives the status (no request). */
export const POLL_MS = 30_000;

type Part = "health" | "test" | "learning" | "server";
const ALL: readonly Part[] = ["health", "test", "learning", "server"];
/** The slow safety net per part; 0 = pushed, never polled. Each is at least STALE_MS (60 s). */
export const PERIOD_MS: Record<Part, number> = { health: 0, learning: 120_000, test: 300_000, server: 300_000 };

export interface StatusStore {
  get(): Snapshot;
  subscribe(listener: () => void): () => void;
  /** Coalesced: a part already in flight runs once more afterwards, never twice in parallel. */
  refresh(parts?: readonly Part[]): void;
  /** Like refresh, but skips a part fetched less than minAgeMs ago. */
  refreshIfOlder(parts: readonly Part[], minAgeMs: number): void;
  /** A value the server pushed. */
  pushHealth(health: Snapshot["health"]): void;
}

export function createStatusStore(rpc: Rpc, tickMs = POLL_MS): StatusStore {
  let snap: Snapshot = EMPTY_SNAPSHOT;
  const listeners = new Set<() => void>();
  const inflight = new Set<Part>();
  const again = new Set<Part>();
  let stopTimer: (() => void) | undefined;
  let stopActive: (() => void) | undefined;
  const pending = new Set<Part>();
  const fetchedAt: Record<Part, number> = { health: 0, test: 0, learning: 0, server: 0 };
  const stale = new Set<Part>();

  const set = (patch: Partial<Snapshot>) => {
    const next = { ...snap, ...patch };
    if (JSON.stringify(next) === JSON.stringify(snap)) return;
    snap = next;
    for (const l of [...listeners]) { try { l(); } catch { /* a listener never breaks the store */ } }
  };

  const fetchPart = async (part: Part) => {
    fetchedAt[part] = Date.now();
    stale.delete(part);
    try {
      if (part === "health") set({ health: await rpc.call("health", {}), healthError: null });
      else if (part === "test") set({ test: await rpc.call("connection.test", {}) });
      else if (part === "server") set({ server: await rpc.call("server.get", {}) });
      else set({ learning: await rpc.call("learning.get", {}) });
    } catch (e) {
      // Health failing means the plugin itself can't answer. The other two keep their last value.
      if (part === "health") set({ healthError: e instanceof Error ? e.message : "request failed" });
    }
  };

  const run = (part: Part) => {
    if (!isActive()) { stale.add(part); return; }
    if (inflight.has(part)) { again.add(part); return; }
    inflight.add(part);
    void (async () => {
      try {
        do { again.delete(part); await fetchPart(part); } while (again.has(part) && listeners.size > 0);
      } finally { inflight.delete(part); }
    })();
  };

  return {
    get: () => snap,
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        for (const p of ALL) run(p);
        stopTimer = activeInterval(() => {
          const now = Date.now();
          for (const p of ALL) if (PERIOD_MS[p] > 0 && now - fetchedAt[p] >= PERIOD_MS[p]) run(p);
        }, tickMs);
        // Back in the window: whatever a signal touched meanwhile, and anything older than a minute.
        stopActive = onActive(() => {
          const now = Date.now();
          for (const p of ALL) if (stale.has(p) || now - fetchedAt[p] >= STALE_MS) run(p);
        });
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) { stopTimer?.(); stopActive?.(); stopTimer = stopActive = undefined; }
      };
    },
    refreshIfOlder(parts, minAgeMs) {
      const now = Date.now();
      this.refresh(parts.filter((p) => now - fetchedAt[p] >= minAgeMs));
    },
    pushHealth(health) { fetchedAt.health = Date.now(); stale.delete("health"); set({ health, healthError: null }); },
    // Every hook instance hears the same realtime signal; batching to a microtask makes that one read.
    refresh(parts = ALL) {
      if (parts.length === 0) return;
      const first = pending.size === 0;
      for (const p of parts) pending.add(p);
      if (first) queueMicrotask(() => { const ps = [...pending]; pending.clear(); for (const p of ps) run(p); });
    },
  };
}

// One store for the whole page: the sidebar badge, the title bar and the chat rows are separate
// plugin slots with separate rpc callers, and a store per caller would double every read. The
// store calls through whichever caller mounted last; they all reach the same plugin server.
let shared: { store: StatusStore; rpc: { current: Rpc } } | null = null;
function storeFor(rpc: Rpc): StatusStore {
  if (!shared) {
    const ref = { current: rpc };
    const proxy = { call: (...args: Parameters<Rpc["call"]>) => (ref.current.call as (...a: unknown[]) => unknown)(...args) } as unknown as Rpc;
    shared = { store: createStatusStore(proxy), rpc: ref };
  }
  shared.rpc.current = rpc;
  return shared.store;
}
/** For tests: each test gets a fresh store. */
export function __resetStatusStore() { shared = null; }

/** Which parts a realtime "changed" signal can move. Health arrives pushed, so it's never refetched for one. */
function partsFor(payload: unknown): readonly Part[] {
  const what = (payload as { what?: unknown } | null)?.what;
  if (what === "learning") return ["learning"];
  if (what === "server") return ["server"];
  if (what === "keys" || what === "connection" || what === "settings") return ALL;
  return [];
}

/** The shared status, re-derived as time passes (the 10-minute stuck rule needs a clock). */
export function useMemoryStatus(): { status: MemoryStatus; snapshot: Snapshot; refresh(parts?: readonly Part[]): void } {
  const store = storeFor(useMemoryRpc());
  const snapshot = useSyncExternalStore(store.subscribe, store.get, store.get);
  const now = useNow(POLL_MS);
  const refresh = useCallback((parts?: readonly Part[]) => store.refresh(parts), [store]);
  useRealtime("changed", (payload) => refresh(partsFor(payload)));
  useRealtime("health", (payload) => { if (payload && typeof payload === "object") store.pushHealth(payload as Snapshot["health"]); });
  // A new upload means more to learn: refresh "still learning" sooner, but never more often than its own schedule.
  useRealtime("activity", (payload) => { if ((payload as ActivitySignal | null)?.kind === "upload") store.refreshIfOlder(["learning"], PERIOD_MS.learning); });
  const connection = useRealtimeConnectionState();
  const seen = useRef(connection);
  useEffect(() => {
    if (seen.current !== "connected" && connection === "connected") refresh();
    seen.current = connection;
  }, [connection, refresh]);
  return { status: deriveStatus(snapshot, now), snapshot, refresh };
}
