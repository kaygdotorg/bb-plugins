import { describe, expect, it, vi } from "vitest";
import { createStatusPush, PUSH_DEBOUNCE_MS, PUSH_RECHECK_MS } from "../lib/rpc-server";

function setup() {
  vi.useFakeTimers();
  const published: Array<[string, unknown]> = [];
  const bb = { realtime: { publish: (c: string, v: unknown) => published.push([c, v]) } } as never;
  let health = { queued: 0, oldestPendingAt: null, authFailing: false, tripwire: null };
  const statuses = new Map<string, { threadId: string; state: string }>();
  const capture = {
    health: vi.fn(async () => health),
    threadStatus: vi.fn(async (id: string) => statuses.get(id) ?? { threadId: id, state: "idle" }),
  };
  const push = createStatusPush(bb, capture as never);
  return { push, published, capture, statuses, setHealth: (h: typeof health) => { health = h; } };
}

describe("status push", () => {
  it("coalesces a burst into one health and one status per thread, and sends only changes", async () => {
    const t = setup();
    try {
      t.push.touch("a"); t.push.touch("a"); t.push.touch("b"); t.push.touch(null);
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(t.published.map(([c]) => c)).toEqual(["health", "thread", "thread"]);
      expect(t.capture.health).toHaveBeenCalledTimes(1);
      t.push.touch("a");
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(t.published).toHaveLength(3);
      t.statuses.set("a", { threadId: "a", state: "saving" });
      t.push.touch("a");
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      expect(t.published.at(-1)).toEqual(["thread", { threadId: "a", state: "saving" }]);
    } finally { t.push.stop(); vi.useRealTimers(); }
  });

  it("rechecks a saving thread and health locally without any activity", async () => {
    const t = setup();
    try {
      t.statuses.set("a", { threadId: "a", state: "saving" });
      t.push.touch("a");
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      const before = t.published.length;
      t.statuses.set("a", { threadId: "a", state: "idle" });
      t.setHealth({ queued: 0, oldestPendingAt: null, authFailing: true, tripwire: null });
      await vi.advanceTimersByTimeAsync(PUSH_RECHECK_MS + PUSH_DEBOUNCE_MS);
      expect(t.published.slice(before).map(([c]) => c).sort()).toEqual(["health", "thread"]);
    } finally { t.push.stop(); vi.useRealTimers(); }
  });
});
