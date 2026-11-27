import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import type { RpcMethods } from "../lib/contract";
import type { rpcContract } from "../lib/rpc-server";

export type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
export const useMemoryRpc = (): Rpc => useRpc<typeof rpcContract>();

export interface Remote<T> {
  data: T | null;
  /** The last fetch failed. data may still hold the previous value (stale). */
  error: string | null;
  loading: boolean;
  refetch(): Promise<void>;
}

export interface Options {
  /** Slow safety net, only while the window is visible and focused; 0 (the default) never polls. Never below MIN_POLL_MS. */
  pollMs?: number;
  /** Skip fetching (a hidden tab, a missing id). */
  enabled?: boolean;
  /** Refetch on the plugin's "changed" signals (default). Off for a value only this page changes. */
  live?: boolean;
  /** Which "activity" signals (uploads, recalls, failures) move this value. Default: none. */
  onActivity?: (signal: ActivitySignal) => boolean;
  /** A realtime channel that carries the value itself, so no request is needed: pick returns it, or undefined if it isn't ours. */
  push?: { channel: string; pick(payload: unknown): unknown };
  /** Allow a poll faster than MIN_POLL_MS: only for short, user-started waits (an import's progress). */
  fast?: boolean;
}

export interface ActivitySignal { id?: string; kind?: string; threadId?: string | null }

/** Status reads are at least this far apart (backfill progress, a running change and key entry opt out with fast). */
export const MIN_POLL_MS = 60_000;
/** On coming back to the window, a value older than this is refetched once. */
export const STALE_MS = 60_000;

// Idle-quiet: every timer and every signal-driven refetch waits while the page is hidden or the
// window is blurred. Coming back runs one refetch per stale value, not one per missed tick.
let focused = true;
let lastActive: boolean | null = null;
const activeListeners = new Set<() => void>();
/** The window is visible and focused. Outside a browser (tests without a document) it's always active. */
export function isActive(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState !== "hidden" && focused;
}
let installed = false;
function install() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  lastActive = isActive();
  const check = () => {
    const now = isActive();
    if (now === lastActive) return;
    lastActive = now;
    if (now) for (const l of [...activeListeners]) { try { l(); } catch { /* one listener never breaks the rest */ } }
  };
  window.addEventListener("focus", () => { focused = true; check(); });
  window.addEventListener("blur", () => { focused = false; check(); });
  document.addEventListener("visibilitychange", check);
}
/** Runs cb each time the page becomes visible and focused again. */
export function onActive(cb: () => void): () => void {
  install();
  activeListeners.add(cb);
  return () => { activeListeners.delete(cb); };
}
/** For tests: reset the focus state. */
export function __setFocused(value: boolean) { install(); focused = value; const now = isActive(); const was = lastActive; lastActive = now; if (now && !was) for (const l of [...activeListeners]) l(); }

/** setInterval that only fires while the page is active. */
export function activeInterval(fn: () => void, ms: number): () => void {
  const timer = setInterval(() => { if (isActive()) fn(); }, ms);
  return () => clearInterval(timer);
}

/** One rpc read that follows the plugin's realtime signals and reconnects; polls only if asked, and only while active. */
export function useRemote<K extends keyof RpcMethods>(method: K, input: RpcMethods[K][0], options: Options = {}): Remote<RpcMethods[K][1]> {
  const rpc = useMemoryRpc();
  const { pollMs = 0, enabled = true, live = true, onActivity, push } = options;
  const fast = options.fast === true;
  const every = pollMs > 0 ? (fast ? pollMs : Math.max(pollMs, MIN_POLL_MS)) : 0;
  const fetchedAt = useRef(0);
  const stale = useRef(false);
  const [data, setData] = useState<RpcMethods[K][1] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(enabled);
  const key = JSON.stringify(input);
  const inputRef = useRef(input);
  inputRef.current = input;
  const alive = useRef(true);
  const seq = useRef(0);

  const inflight = useRef(false);
  const again = useRef(false);

  // One request at a time. A signal that lands mid-request asks for one more run afterwards, so a
  // burst of activity signals never stacks up requests. An unchanged answer keeps the old object,
  // so nothing below re-renders for it.
  const refetch = useCallback(async () => {
    if (!enabled) return;
    if (inflight.current) { again.current = true; return; }
    inflight.current = true;
    try {
      do {
        again.current = false;
        const mine = ++seq.current;
        try {
          const value = await (rpc.call as (m: string, i: unknown) => Promise<RpcMethods[K][1]>)(method, inputRef.current);
          if (!alive.current || mine !== seq.current) continue;
          fetchedAt.current = Date.now();
          stale.current = false;
          setData((old) => (old !== null && JSON.stringify(old) === JSON.stringify(value) ? old : value));
          setError(null);
        } catch (e) {
          if (!alive.current || mine !== seq.current) continue;
          setError(e instanceof Error ? e.message : "request failed");
        } finally {
          if (alive.current && mine === seq.current) setLoading(false);
        }
      } while (again.current && alive.current);
    } finally { inflight.current = false; }
  }, [rpc, method, enabled]);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    setLoading(enabled);
    void refetch();
    if (!enabled || every <= 0) return;
    return activeInterval(() => void refetch(), every);
  }, [refetch, key, every, enabled]);

  /** A signal while away only marks the value stale; coming back fetches it once. */
  const signal = useCallback(() => { if (isActive()) void refetch(); else stale.current = true; }, [refetch]);
  useEffect(() => onActive(() => {
    if (stale.current || (every > 0 && Date.now() - fetchedAt.current >= STALE_MS)) void refetch();
  }), [refetch, every]);
  useRealtime("changed", () => { if (live) signal(); });
  useRealtime("activity", (payload) => { if (onActivity?.((payload ?? {}) as ActivitySignal)) signal(); });
  useRealtime(push?.channel ?? "__none", (payload) => {
    if (!push) return;
    const value = push.pick(payload);
    if (value === undefined) return;
    fetchedAt.current = Date.now();
    setData((old) => (old !== null && JSON.stringify(old) === JSON.stringify(value) ? old : value as RpcMethods[K][1]));
    setError(null);
    setLoading(false);
  });
  const connection = useRealtimeConnectionState();
  const seen = useRef(connection);
  useEffect(() => {
    if (seen.current !== "connected" && connection === "connected") signal();
    seen.current = connection;
  }, [connection, signal]);

  return { data, error, loading, refetch };
}

/** Run a mutation; the page refetches from the realtime signal, and again directly. */
export function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async (name: string, fn: () => Promise<unknown>) => {
    setBusy(name);
    setError(null);
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : "failed"); }
    finally { setBusy(null); }
  }, []);
  return { busy, error, run };
}

/** Re-render every few seconds so "4s ago" stays honest. */
export function useNow(everyMs = 5000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), everyMs);
    return () => window.clearInterval(timer);
  }, [everyMs]);
  return now;
}

/** Chat titles and project names for raw ids, fetched once per set of ids. Unknown ids stay absent. */
export function useLabels(threadIds: readonly string[], projectIds: readonly string[] = []) {
  const threads = [...new Set(threadIds)].sort();
  const projects = [...new Set(projectIds)].sort();
  const enabled = threads.length + projects.length > 0;
  const labels = useRemote("labels.get", { threadIds: threads, projectIds: projects }, { enabled, pollMs: 0, live: false });
  return {
    thread: (id: string): string | null => labels.data?.threads[id] ?? null,
    project: (id: string): string | null => labels.data?.projects[id] ?? null,
  };
}
