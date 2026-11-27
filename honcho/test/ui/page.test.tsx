import { __resetStatusStore } from "../../ui/use-status";
// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { experimental_PluginRpcRefusal } from "@get-bb/plugin-sdk";
import type { HarnessState } from "../../lib/contract";

afterEach(() => { cleanup(); __resetStatusStore(); });

const harness = (patch: Partial<HarnessState> = {}): HarnessState => ({
  machineId: "dev", claude: { hookInstalled: false, handedOver: false, pluginVersion: null }, codex: { hookInstalled: false, handedOver: false, trusted: null }, backups: [], ...patch,
});
const health = { oldestPendingAt: null, queued: 0, authFailing: false, tripwire: null };

async function page(subPath: string, rpc: Record<string, (input: any) => unknown>) {
  const a = await loadPluginApp(() => import("../../app"));
  return renderSlot(a.navPanels[0]!, { subPath }, { rpc: rpc as never });
}
const calls = (slot: Awaited<ReturnType<typeof page>>, method: string) => slot.inspection.rpcCalls.filter((c) => c.method === method);

describe("tabs", () => {
  it("opens another tab through the panel route", async () => {
    const slot = await page("", { "activity.list": () => [] });
    expect(slot.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Home", "Memories", "Groups", "Settings"]);
    expect(slot.getByRole("tab", { name: "Home" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(slot.getByRole("tab", { name: "Settings" }));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toPluginPanel", path: "memory", options: { subPath: "settings" } });
  });
});

describe("activity", () => {
  it("shows empty, then rows with counts, flags and a thread link", async () => {
    const empty = await page("activity", { "activity.list": () => [] });
    expect(await empty.findByText("Nothing yet")).toBeTruthy();
    empty.lifecycle.unmount();
    const slot = await page("activity", {
      "labels.get": () => ({ threads: { t9: "Fix the login bug" }, projects: {} }),
      "activity.list": () => [
        { id: 2, at: Date.now(), kind: "upload", threadId: "t9", summary: "uploaded a batch", messages: 4, redactions: 2, reasoning: true },
        { id: 1, at: Date.now(), kind: "failure", summary: "upload failed", error: "offline" },
      ],
    });
    expect(await slot.findByText("uploaded a batch")).toBeTruthy();
    expect(slot.getByText("4 messages · 2 hidden")).toBeTruthy();
    expect(slot.getByText("With thinking")).toBeTruthy();
    fireEvent.click(await slot.findByLabelText("open chat Fix the login bug"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "t9" });
  });

  it("shows an offline state when nothing could be loaded", async () => {
    const slot = await page("activity", { "activity.list": () => { throw new Error("nope"); } });
    expect(await slot.findByRole("alert")).toBeTruthy();
  });
});

describe("conclusions", () => {
  const c = (id: string, extra = {}) => ({ id, content: `fact ${id}`, observer_id: "a", observed_id: "b", created_at: "2026-01-01T00:00:00Z", agentWritten: false, confirmed: false, ...extra });
  it("searches and confirms with \"That's right\"", async () => {
    const slot = await page("conclusions", { "conclusions.list": () => [c("1", { agentWritten: true })], "conclusions.confirm": () => ({ ok: true }) });
    expect(await slot.findByText("written by an agent")).toBeTruthy();
    fireEvent.change(slot.getByLabelText("Search what memory has learned"), { target: { value: "vitest" } });
    fireEvent.submit(slot.getByRole("search"));
    await waitFor(() => expect(calls(slot, "conclusions.list").some((x) => (x.input as any).query === "vitest")).toBe(true));
    fireEvent.click(slot.getByText("That's right"));
    await waitFor(() => expect(calls(slot, "conclusions.confirm")[0]!.input).toEqual({ id: "1" }));
  });

  it("Wrong? then Remove: holds the row with Undo and a countdown, and Undo cancels", async () => {
    let hidden = false;
    const slot = await page("conclusions", {
      "conclusions.list": () => (hidden ? [] : [c("1")]),
      "conclusions.remove": () => { hidden = true; return { undoToken: "tok", dueAt: Date.now() + 10_000 }; },
      "conclusions.undo": () => { hidden = false; return { ok: true }; },
    });
    fireEvent.click(await slot.findByText("Wrong?"));
    fireEvent.click(slot.getByText("Remove"));
    await waitFor(() => expect(calls(slot, "conclusions.remove")[0]!.input).toEqual({ ids: ["1"] }));
    expect(await slot.findByText("Removed")).toBeTruthy();
    expect(slot.getByText(/^(10|9)s$/)).toBeTruthy();
    // The server hides it now; the row stays in place while the countdown runs.
    await waitFor(() => expect(calls(slot, "conclusions.list").length).toBeGreaterThan(1));
    expect(slot.getByText("fact 1")).toBeTruthy();
    fireEvent.click(slot.getByText("Undo"));
    await waitFor(() => expect(calls(slot, "conclusions.undo")[0]!.input).toEqual({ undoToken: "tok" }));
    expect(await slot.findByText("Wrong?")).toBeTruthy();
    expect(slot.getByText("fact 1")).toBeTruthy();
  });

  it("Wrong? then Edit saves the corrected text and says Updated", async () => {
    const slot = await page("conclusions", {
      "conclusions.list": () => [c("1")],
      "conclusions.edit": () => ({ undoToken: "tok", dueAt: Date.now() + 10_000, id: "2" }),
    });
    fireEvent.click(await slot.findByText("Wrong?"));
    fireEvent.click(slot.getByText("Edit"));
    const box = slot.getByLabelText("Corrected memory") as HTMLInputElement;
    expect(box.value).toBe("fact 1");
    expect((slot.getByText("Save") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(box, { target: { value: "fact one, corrected" } });
    fireEvent.click(slot.getByText("Save"));
    await waitFor(() => expect(calls(slot, "conclusions.edit")[0]!.input).toEqual({ id: "1", content: "fact one, corrected" }));
    expect(await slot.findByText("Updated")).toBeTruthy();
    expect(slot.getByText("Undo")).toBeTruthy();
  });

  it("Edit's Cancel leaves the memory alone", async () => {
    const slot = await page("conclusions", { "conclusions.list": () => [c("1")] });
    fireEvent.click(await slot.findByText("Wrong?"));
    fireEvent.click(slot.getByText("Edit"));
    fireEvent.click(slot.getByText("Cancel"));
    expect(slot.queryByLabelText("Corrected memory")).toBeNull();
    expect(calls(slot, "conclusions.edit")).toHaveLength(0);
  });
});

describe("conclusions search", () => {
  const c = (id: string, content: string) => ({ id, content, observer_id: "a", observed_id: "b", created_at: "2026-01-01T00:00:00Z", agentWritten: false, confirmed: false });
  const texts = (slot: Awaited<ReturnType<typeof page>>) => within(slot.getByLabelText("Things memory has learned")).getAllByRole("listitem").map((li) => li.querySelector("p")!.textContent);

  it("puts exact matches first and says how many matched, never 50", async () => {
    const slot = await page("conclusions", { "conclusions.list": (i: { query?: string }) => i.query ? [c("1", "unrelated health fact"), c("2", "Works with a TESTER"), c("3", "other")] : [c("9", "x")] });
    fireEvent.change(slot.getByLabelText("Search what memory has learned"), { target: { value: "tester" } });
    fireEvent.submit(slot.getByRole("search"));
    expect(await slot.findByText(/1 thing matches "tester", plus 2 related/)).toBeTruthy();
    expect(texts(slot)[0]).toBe("Works with a TESTER");
    expect(slot.queryByText(/50/)).toBeNull();
  });

  it("says so when nothing matches exactly", async () => {
    const slot = await page("conclusions", { "conclusions.list": (i: { query?: string }) => i.query ? [c("1", "close idea")] : [] });
    fireEvent.change(slot.getByLabelText("Search what memory has learned"), { target: { value: "rita" } });
    fireEvent.submit(slot.getByRole("search"));
    expect(await slot.findByText(/Nothing says "rita" exactly. 1 related thing/)).toBeTruthy();
  });

  it("a new query replaces the old one: focus selects the text, and clear empties it", async () => {
    const slot = await page("conclusions", { "conclusions.list": () => [c("1", "a")] });
    const box = (await slot.findByLabelText("Search what memory has learned")) as HTMLInputElement;
    fireEvent.change(box, { target: { value: "FAKE" } });
    fireEvent.submit(slot.getByRole("search"));
    fireEvent.focus(box);
    expect([box.selectionStart, box.selectionEnd]).toEqual([0, 4]);
    fireEvent.click(slot.getByLabelText("Clear the search"));
    expect(box.value).toBe("");
    await waitFor(() => expect(calls(slot, "conclusions.list").at(-1)!.input).toEqual({ limit: 50 }));
  });
});

describe("plain words", () => {
  it("maps legacy activity summaries to plain words", async () => {
    const slot = await page("activity", { "activity.list": () => [
      { id: 1, at: Date.now(), kind: "harness", summary: "session rebuilt with the harness capture off at seq 11; capture will cover seq 12 on, once the old honcho plugin is seen quiet" },
      { id: 2, at: Date.now(), kind: "recall", summary: "per-turn memory: 5 excerpts" },
      { id: 3, at: Date.now(), kind: "recall", summary: "session memory injected (scope personal)" },
    ] });
    expect(await slot.findByText("looked up 5 memories for a message")).toBeTruthy();
    expect(slot.getByText("gave the assistant memory for group personal")).toBeTruthy();
    expect(slot.queryByText(/seq|harness|scope/)).toBeNull();
    expect(slot.getByText("Show problems only")).toBeTruthy();
    slot.lifecycle.unmount();
    const privacy = await page("privacy", { "privacy.get": () => ({ denyRemotes: [], denyPaths: [], patterns: [] }), "pause.list": () => [] });
    expect(await privacy.findByText(/patterns \(advanced\)/)).toBeTruthy();
    expect(privacy.queryByText(/regular expressions|git address/)).toBeNull();
  });
});


describe("badge", () => {
  async function badge(h: object) {
    cleanup(); __resetStatusStore();
    const a = await loadPluginApp(() => import("../../app"));
    const hook = a.navPanels[0]!.experimental_useBadge!;
    let value: unknown = "unset";
    const Probe = () => { value = hook(); return null; };
    const slot = renderSlot({ component: Probe }, {}, { rpc: { health: () => ({ ...health, ...h }) } as never });
    await waitFor(() => expect(slot.inspection.rpcCalls.length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 0));
    return () => value;
  }
  it("is quiet when healthy and for fresh pending items", async () => {
    expect((await badge({ queued: 2, oldestPendingAt: Date.now() - 30_000 }))()).toBeNull();
  });
  it("shows on auth failure, tripwire, and an item older than 10 minutes", async () => {
    expect((await badge({ authFailing: true }))()).toMatchObject({ tone: "critical" });
    expect((await badge({ tripwire: "claude-honcho session found" }))()).toMatchObject({ tone: "critical" });
    const stuck = (await badge({ queued: 3, oldestPendingAt: Date.now() - 11 * 60_000 }))() as Record<string, unknown>;
    expect(stuck).toMatchObject({ tone: "warning", label: "Memory: 3 messages have waited more than 10 minutes to be saved." });
    // a dot: neither count nor text
    expect(stuck.count).toBeUndefined();
    expect(stuck.text).toBeUndefined();
  });
});

describe("chat titles instead of ids", () => {

  it("never shows a raw id when the title is unknown", async () => {
    const slot = await page("activity", { "activity.list": () => [{ id: 1, at: Date.now(), kind: "upload", threadId: "thr_zzz", summary: "saved" }], "labels.get": () => ({ threads: { thr_zzz: null }, projects: {} }) });
    expect(await slot.findByText("untitled chat")).toBeTruthy();
    expect(slot.container.textContent).not.toContain("thr_zzz");
  });
});

describe("conclusions: plain words", () => {
  const c = (id: string, extra = {}) => ({ id, content: `fact ${id}`, observer_id: "a", observed_id: "b", created_at: "2026-01-01T00:00:00Z", agentWritten: false, confirmed: false, ...extra });
  it("labels by origin, explains confirm, and falls back to agentWritten", async () => {
    const slot = await page("conclusions", { "conclusions.list": () => [c("1", { origin: "learned" }), c("2", { agentWritten: true }), c("3", { origin: "confirmed", confirmed: true })] });
    expect(await slot.findByText("learned")).toBeTruthy();
    expect(slot.getByText("written by an agent")).toBeTruthy();
    expect(slot.getByText("confirmed")).toBeTruthy();
    expect(slot.getByText(/"That's right" makes memory trust it more/)).toBeTruthy();
    expect(slot.getAllByText("That's right")).toHaveLength(2);
    expect(slot.getAllByText("Wrong?")).toHaveLength(3);
  });
});
