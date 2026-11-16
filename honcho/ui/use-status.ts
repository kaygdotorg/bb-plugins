// One shared memory-status poll for the page's whole plugin scope. The sidebar badge, the title bar
// and Home all read the same store, so together they cost one health read per signal, and one
// health read every POLL_MS, and a connection test, learning and server read every other one.
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { useRealtime, useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";
import { useMemoryRpc, useNow, type Rpc } from "./data";
import { EMPTY_SNAPSHOT, deriveStatus, type MemoryStatus, type Snapshot } from "./status";

export const POLL_MS = 30_000;

type Part = "health" | "test" | "learning" | "server";
const ALL: readonly Part[] = ["health", "test", "learning", "server"];

export interface StatusStore {
  get(): Snapshot;
  subscribe(listener: () => void): () => void;
  /** Coalesced: a part already in flight runs once more afterwards, never twice in parallel. */
  refresh(parts?: readonly Part[]): void;
}

export function createStatusStore(rpc: Rpc, pollMs = POLL_MS): StatusStore {
  let snap: Snapshot = EMPTY_SNAPSHOT;
  const listeners = new Set<() => void>();
  const inflight = new Set<Part>();
  const again = new Set<Part>();
  let timer: ReturnType<typeof setInterval> | undefined;
  const pending = new Set<Part>();

  const set = (patch: Partial<Snapshot>) => {
    const next = { ...snap, ...patch };
    if (JSON.stringify(next) === JSON.stringify(snap)) return;
    snap = next;
    for (const l of [...listeners]) { try { l(); } catch { /* a listener never breaks the store */ } }
  };

  const fetchPart = async (part: Part) => {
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
        // Health is local; the connection test and learning reach the server, so they run every other tick.
        let tick = 0;
        timer = setInterval(() => { tick++; run("health"); if (tick % 2 === 0) { run("test"); run("learning"); run("server"); } }, pollMs);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && timer !== undefined) { clearInterval(timer); timer = undefined; }
      };
    },
    // Every hook instance hears the same realtime signal; batching to a microtask makes that one read.
    refresh(parts = ALL) {
      const first = pending.size === 0;
      for (const p of parts) pending.add(p);
      if (first) queueMicrotask(() => { const ps = [...pending]; pending.clear(); for (const p of ps) run(p); });
    },
  };
}

const stores = new WeakMap<object, StatusStore>();
function storeFor(rpc: Rpc): StatusStore {
  let store = stores.get(rpc);
  if (!store) { store = createStatusStore(rpc); stores.set(rpc, store); }
  return store;
}

/** Which parts a realtime "changed" signal can move. Uploads and failures move health only. */
function partsFor(payload: unknown): readonly Part[] {
  const what = (payload as { what?: unknown } | null)?.what;
  if (what === "learning") return ["learning"];
  if (what === "server") return ["server"];
  if (what === "keys" || what === "connection" || what === "settings") return ALL;
  return ["health"];
}

/** The shared status, re-derived as time passes (the 10-minute stuck rule needs a clock). */
export function useMemoryStatus(): { status: MemoryStatus; snapshot: Snapshot; refresh(parts?: readonly Part[]): void } {
  const store = storeFor(useMemoryRpc());
  const snapshot = useSyncExternalStore(store.subscribe, store.get, store.get);
  const now = useNow(POLL_MS);
  const refresh = useCallback((parts?: readonly Part[]) => store.refresh(parts), [store]);
  useRealtime("changed", (payload) => refresh(partsFor(payload)));
  useRealtime("activity", () => refresh(["health"]));
  const connection = useRealtimeConnectionState();
  const seen = useRef(connection);
  useEffect(() => {
    if (seen.current !== "connected" && connection === "connected") refresh();
    seen.current = connection;
  }, [connection, refresh]);
  return { status: deriveStatus(snapshot, now), snapshot, refresh };
}
