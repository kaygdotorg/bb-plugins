import { __resetStatusStore } from "../../ui/use-status";
import { __setFocused } from "../../ui/data";
// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { HarnessState } from "../../lib/contract";
import { badgeFor, checklistVisible, deriveProblems, deriveStatus, setupSteps, tripwireThread, type Snapshot } from "../../ui/status";
import { resolveRoute } from "../../ui/page";
import { learningLine } from "../../ui/learning";

afterEach(() => { cleanup(); __resetStatusStore(); });

const NOW = 10_000_000;
const healthy = { oldestPendingAt: null, queued: 0, authFailing: false, tripwire: null };
const snap = (patch: Partial<Snapshot> = {}): Snapshot => ({ health: healthy, healthError: null, test: { ok: true, latencyMs: 5 }, learning: { pending: 0, inProgress: 0, lastRun: null }, ...patch });
const harness = (on: boolean): HarnessState => ({ machineId: "dev", claude: { hookInstalled: on, handedOver: on, pluginVersion: null }, codex: { hookInstalled: on, handedOver: on, trusted: null }, backups: [] });

describe("status derivation", () => {
  it.each([
    ["healthy", snap(), "saving", "Saving"],
    ["learning", snap({ learning: { pending: 9, inProgress: 3, lastRun: null } }), "saving", "Saving · 12 still learning"],
    ["auth via health", snap({ health: { ...healthy, authFailing: true } }), "login", "Login rejected"],
    ["auth via test", snap({ test: { ok: false, latencyMs: null, error: "key rejected" } }), "login", "Login rejected"],
    ["unreachable", snap({ health: { ...healthy, queued: 3 }, test: { ok: false, latencyMs: null, error: "unreachable" } }), "offline", "Offline · 3 waiting"],
    ["checking", snap({ health: null, test: null, learning: null }), "checking", "Checking…"],
    ["plugin down", snap({ health: null, healthError: "boom" }), "unavailable", "Status unavailable"],
  ] as const)("%s", (_name, s, state, line) => {
    const status = deriveStatus(s, NOW);
    expect(status.state).toBe(state);
    expect(status.line).toBe(line);
  });

  it("lists each problem with one sentence and one fix", () => {
    expect(deriveProblems(snap(), NOW)).toEqual([]);
    expect(deriveProblems(snap({ health: { ...healthy, authFailing: true } }), NOW)[0]!.fix).toEqual({ kind: "settings", label: "Check the key", section: "server" });
    expect(deriveProblems(snap({ test: { ok: false, latencyMs: null, error: "unreachable" } }), NOW)[0]).toMatchObject({ id: "offline", fix: { section: "server" } });
    expect(deriveProblems(snap({ health: { ...healthy, tripwire: "claude-honcho is capturing thread thr_9" } }), NOW)[0]!.fix).toEqual({ kind: "thread", label: "Open that chat", threadId: "thr_9" });
    expect(deriveProblems(snap({ health: { ...healthy, tripwire: "something odd" } }), NOW)[0]!.fix.kind).toBe("handOver");
    const stuck = deriveProblems(snap({ health: { ...healthy, queued: 1, oldestPendingAt: NOW - 11 * 60_000 } }), NOW);
    expect(stuck).toEqual([expect.objectContaining({ id: "stuck", tone: "warning", sentence: "1 message has waited more than 10 minutes to be saved.", fix: { kind: "flush", label: "Try again now" } })]);
  });

  it("never flags a fresh queue, and folds a stuck queue into a login or server problem", () => {
    expect(deriveProblems(snap({ health: { ...healthy, queued: 4, oldestPendingAt: NOW - 9 * 60_000 } }), NOW)).toEqual([]);
    const old = { ...healthy, queued: 4, oldestPendingAt: NOW - 60 * 60_000 };
    expect(deriveProblems(snap({ health: { ...old, authFailing: true } }), NOW).map((p) => p.id)).toEqual(["login"]);
    expect(deriveProblems(snap({ health: old, test: { ok: false, latencyMs: null, error: "unreachable" } }), NOW).map((p) => p.id)).toEqual(["offline"]);
  });

  it("badges a dot naming the top problem, null when healthy", () => {
    expect(badgeFor(deriveStatus(snap(), NOW))).toBeNull();
    const b = badgeFor(deriveStatus(snap({ health: { ...healthy, authFailing: true, tripwire: "x" } }), NOW))!;
    expect(b).toEqual({ tone: "critical", label: "Memory: Your memory server rejected the key, so new messages aren't being saved. (and 1 more problem)" });
  });

  it("parses the tripwire's chat", () => {
    expect(tripwireThread("claude-honcho is capturing thread thr_1")).toBe("thr_1");
    expect(tripwireThread(null)).toBeNull();
  });

  it("says how much is still learning", () => {
    expect(learningLine(null)).toBe("Checking what's still learning…");
    expect(learningLine({ pending: 2, inProgress: 1, lastRun: null })).toBe("Still learning (3)");
    expect(learningLine({ pending: 0, inProgress: 0, lastRun: null })).toBe("Up to date");
  });
});

describe("setup checklist", () => {
  it("shows while a required step is not done and hides when they all are", () => {
    const todo = setupSteps({ test: { ok: true, latencyMs: 1 }, harness: harness(false), backfill: null });
    expect(todo.map((s) => [s.id, s.done])).toEqual([["server", true], ["assistants", false], ["handOver", false], ["import", null]]);
    expect(checklistVisible(todo)).toBe(true);
    const done = setupSteps({ test: { ok: true, latencyMs: 1 }, harness: harness(true), backfill: { running: false, done: 0, total: 0 } });
    expect(done.find((s) => s.id === "import")!.done).toBe(false);
    expect(checklistVisible(done)).toBe(false);
    expect(checklistVisible(setupSteps({ test: null, harness: null, backfill: null }))).toBe(false);
  });
});

describe("routes", () => {
  it.each([
    ["", "home", null], ["home", "home", null], ["activity", "home", "activity"], ["memories", "memories", null], ["conclusions", "memories", null],
    ["groups", "groups", null], ["settings", "settings", null], ["settings/server", "settings", "server"], ["peers", "settings", "assistants"],
    ["privacy", "settings", "privacy"], ["connection", "settings", "server"], ["keys", "settings", "server"], ["nonsense/x", "home", null], ["%E0%A4%A", "home", null],
  ] as const)("%s", (subPath, tab, section) => {
    expect(resolveRoute(subPath)).toEqual({ tab, section });
  });
});

const learning = { pending: 2, inProgress: 1, lastRun: { status: "completed", at: "2026-11-16T09:00:00Z" } };
const base = {
  health: () => healthy, "connection.test": () => ({ ok: true, latencyMs: 5 }), "learning.get": () => learning,
  "harness.state": () => harness(true), "backfill.progress": () => ({ running: false, done: 0, total: 0 }), "activity.list": () => [],
};
async function app() { return loadPluginApp(() => import("../../app")); }
async function home(rpc: Record<string, (input: any) => unknown>, subPath = "") {
  const a = await app();
  return renderSlot(a.navPanels[0]!, { subPath }, { rpc: { ...base, ...rpc } as never });
}
const calls = (slot: Awaited<ReturnType<typeof home>>, method: string) => slot.inspection.rpcCalls.filter((c) => c.method === method);

describe("home", () => {
  it("shows a server problem with its fix, which opens the change plan right here", async () => {
    const profile = { target: "root@srv1", layout: "native-systemd", hostname: "srv1", honchoVersion: "3.6.1", envFile: null, envSet: [], services: [], updater: null, diskFreeBytes: null, probedAt: "2026-11-16T00:00:00.000Z" };
    const server = { target: "root@srv1", profile, error: null, running: null, problems: [{ kind: "service-down", tone: "critical", role: "deriver", text: "The background processor isn't running (honcho-deriver.service).", fix: { label: "Restart it", action: "restart:deriver" } }] };
    const plan = { id: "plan_9", kind: "restart", title: "Restart the background processor", steps: [{ id: "check", title: "Check that it's running" }], backup: null, rollback: null, confirmText: null, createdAt: "", expiresAt: "" };
    const slot = await home({ "server.get": () => server, "server.plan": () => plan });
    fireEvent.click(await slot.findByText("Restart it"));
    await waitFor(() => expect(calls(slot, "server.plan")[0]!.input).toEqual({ kind: "restart", input: { role: "deriver" } }));
    expect(await slot.findByRole("dialog", { name: "Restart the background processor" })).toBeTruthy();
  });

  it("is the default tab: status, still learning, consolidate", async () => {
    const slot = await home({ "learning.consolidate": () => ({ ok: true }) });
    expect(await slot.findByText("Saving · 3 still learning")).toBeTruthy();
    expect(slot.getByText("Still learning (3)")).toBeTruthy();
    expect(slot.getByText(/Last consolidated .* · completed/)).toBeTruthy();
    expect(slot.queryByLabelText("Problems")).toBeNull();
    expect(slot.queryByLabelText("Set up memory")).toBeNull();
    fireEvent.click(slot.getByText("Consolidate now"));
    await waitFor(() => expect(calls(slot, "learning.consolidate")).toHaveLength(1));
  });

  it("a rejected key shows one fix that opens Settings > Server and key", async () => {
    const slot = await home({ health: () => ({ ...healthy, authFailing: true }) });
    expect(await slot.findByText(/rejected the key/)).toBeTruthy();
    fireEvent.click(slot.getByText("Check the key"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toPluginPanel", path: "memory", options: { subPath: "settings/server" } });
  });

  it("a stuck queue retries now; a tripwire opens its chat", async () => {
    const slot = await home({ health: () => ({ ...healthy, queued: 2, oldestPendingAt: Date.now() - 20 * 60_000, tripwire: "claude-honcho is capturing thread thr_7" }), "capture.flush": () => ({ ok: true }) });
    fireEvent.click(await slot.findByText("Try again now"));
    await waitFor(() => expect(calls(slot, "capture.flush")).toHaveLength(1));
    fireEvent.click(slot.getByText("Open that chat"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "thr_7" });
  });

  it("shows the checklist until the required steps are done, with one button per step", async () => {
    let state = harness(false);
    const slot = await home({ "harness.state": () => state, "harness.connect": () => (state = { ...state, claude: { ...state.claude, hookInstalled: true }, codex: { ...state.codex, hookInstalled: true } }), "harness.handOver": () => (state = harness(true)) });
    expect(await slot.findByLabelText("Set up memory")).toBeTruthy();
    fireEvent.click(slot.getByText("Turn on"));
    await waitFor(() => expect(calls(slot, "harness.connect")).toHaveLength(1));
    fireEvent.click(await slot.findByText("Turn them off"));
    await waitFor(() => expect(calls(slot, "harness.handOver")).toHaveLength(1));
    await waitFor(() => expect(slot.queryByLabelText("Set up memory")).toBeNull());
  });

  it("shows the newest 10 activity entries, and Show all expands in place", async () => {
    const entries = Array.from({ length: 14 }, (_, i) => ({ id: 14 - i, at: Date.now(), kind: "upload", summary: `entry ${14 - i}` }));
    const slot = await home({ "activity.list": () => entries });
    expect(await slot.findByText("entry 14")).toBeTruthy();
    expect(slot.queryByText("entry 4")).toBeNull();
    fireEvent.click(slot.getByText("Show all"));
    expect(await slot.findByText("entry 1")).toBeTruthy();
    expect(slot.getByText("Show problems only")).toBeTruthy();
  });

  it("the old activity link opens the full list", async () => {
    const entries = Array.from({ length: 12 }, (_, i) => ({ id: i, at: Date.now(), kind: "upload", summary: `entry ${i}` }));
    const slot = await home({ "activity.list": () => entries }, "activity");
    expect(await slot.findByText("entry 11")).toBeTruthy();
    expect(slot.getByText("entry 0")).toBeTruthy();
    expect(slot.queryByText("Show all")).toBeNull();
  });
});

describe("title bar and badge share one status poll", () => {
  it("renders the short status in the title bar", async () => {
    const a = await app();
    const Header = a.navPanels[0]!.headerContent!;
    const slot = renderSlot({ component: Header }, { subPath: "" }, { rpc: base as never });
    expect(await slot.findByText("Saving · 3 still learning")).toBeTruthy();
  });

  it("badge, title bar and Home together read health once per signal", async () => {
    const a = await app();
    const panel = a.navPanels[0]!;
    const Header = panel.headerContent!;
    const Page = panel.component;
    let badge: unknown = "unset";
    const All = () => { badge = panel.experimental_useBadge!(); return <><Header subPath="" /><Page subPath="" /></>; };
    const slot = renderSlot({ component: All }, {}, { rpc: { ...base, health: () => ({ ...healthy, authFailing: true }) } as never });
    await slot.findByText("Check the key");
    expect(badge).toMatchObject({ tone: "critical" });
    await waitFor(() => expect(calls(slot, "connection.test")).toHaveLength(1));
    expect(calls(slot, "health")).toHaveLength(1);
    expect(calls(slot, "learning.get")).toHaveLength(1);
    // Activity no longer refetches health: the server pushes it.
    await slot.emitRealtime("activity", { kind: "upload", threadId: "t1" });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls(slot, "health")).toHaveLength(1);
    expect(calls(slot, "connection.test")).toHaveLength(1);
    // learning was read moments ago, so an upload does not read it again before its 2-minute schedule.
    expect(calls(slot, "learning.get")).toHaveLength(1);
    await slot.emitRealtime("health", { ...healthy, authFailing: false });
    await waitFor(() => expect(badge).toBeNull());
    expect(calls(slot, "health")).toHaveLength(1);
  });

  it("reads nothing while the window is away, then catches up once", async () => {
    const a = await app();
    const panel = a.navPanels[0]!;
    const Header = panel.headerContent!;
    const slot = renderSlot({ component: () => <Header subPath="" /> }, {}, { rpc: base as never });
    await waitFor(() => expect(calls(slot, "connection.test")).toHaveLength(1));
    __setFocused(false);
    try {
      await slot.emitRealtime("changed", { what: "settings" });
      await new Promise((r) => setTimeout(r, 20));
      expect(calls(slot, "connection.test")).toHaveLength(1);
    } finally { __setFocused(true); }
    await waitFor(() => expect(calls(slot, "connection.test")).toHaveLength(2));
    expect(calls(slot, "health")).toHaveLength(2);
  });

  it("never throws and stays quiet when the status can't be read", async () => {
    const a = await app();
    const hook = a.navPanels[0]!.experimental_useBadge!;
    let value: unknown = "unset";
    const Probe = () => { value = hook(); return null; };
    const slot = renderSlot({ component: Probe }, {}, { rpc: { health: () => { throw new Error("down"); }, "connection.test": () => { throw new Error("down"); }, "learning.get": () => { throw new Error("down"); } } as never });
    await waitFor(() => expect(calls(slot, "health").length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 0));
    expect(value).toBeNull();
  });
});
