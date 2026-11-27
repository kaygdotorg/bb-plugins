import { __resetStatusStore } from "../../ui/use-status";
// @vitest-environment jsdom
// Memory › Settings (Q56): the sections moved here from the old privacy, assistants, connection
// and keys tabs, plus the settings rows with their source chips and resets.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { experimental_PluginRpcRefusal } from "@get-bb/plugin-sdk";
import type { HarnessState, SettingView } from "../../lib/contract";
import { SettingsTab, sectionFromSubPath } from "../../ui/settings";

afterEach(() => { cleanup(); __resetStatusStore(); });

const harness = (patch: Partial<HarnessState> = {}): HarnessState => ({
  machineId: "dev", claude: { hookInstalled: false, handedOver: false, pluginVersion: null }, codex: { hookInstalled: false, handedOver: false, trusted: null }, backups: [], ...patch,
});
const health = { oldestPendingAt: null, queued: 0, authFailing: false, tripwire: null };

async function settingsPage(section: string, rpc: Record<string, (input: any) => unknown>) {
  return renderSlot({ component: SettingsTab }, { section }, { rpc: rpc as never });
}
type Slot = Awaited<ReturnType<typeof settingsPage>>;
const calls = (slot: Slot, method: string) => slot.inspection.rpcCalls.filter((c) => c.method === method);
/** Queries inside the Privacy section only (other sections have their own Save buttons). */
const priv = (slot: Slot) => within(slot.getByRole("region", { name: "Privacy" }));

describe("peers", () => {
  it("renames and explains what a rename does", async () => {
    const slot = await settingsPage("assistants", { "peers.list": () => [{ providerId: "codex", peer: "codex", firstSeen: null }], "peers.rename": () => ({ ok: true }) });
    expect(await slot.findByText(/starts a new name from now on/)).toBeTruthy();
    fireEvent.click(await slot.findByText("Rename"));
    fireEvent.change(slot.getByLabelText("Name for codex"), { target: { value: "codex_two" } });
    fireEvent.click(slot.getByText("Save"));
    await waitFor(() => expect(calls(slot, "peers.rename")[0]!.input).toEqual({ providerId: "codex", peer: "codex_two" }));
  });
});

describe("privacy", () => {
  const settings = { denyRemotes: [], denyPaths: [], patterns: [], deleteOnDelete: true, purgeConclusionsOnDelete: true };
  it("tests text and shows the redacted output with its count", async () => {
    const slot = await settingsPage("privacy", {
      "pause.list": () => [], "privacy.get": () => settings,
      "privacy.test": ({ text }: { text: string }) => ({ text: text.replace("hunter2", "[REDACTED]"), count: 1 }),
    });
    fireEvent.change(await slot.findByLabelText("Text to try"), { target: { value: "pw hunter2" } });
    fireEvent.click(slot.getByText("Try it"));
    expect((await slot.findByLabelText("Text after hiding")).textContent).toBe("pw [REDACTED]");
    expect(slot.getByText("1 would be hidden")).toBeTruthy();
    expect(calls(slot, "privacy.test")[0]!.input).toEqual({ text: "pw hunter2" });
  });

  it("lists pauses with unpause, and flips the delete toggles with the agreed copy", async () => {
    const slot = await settingsPage("privacy", {
      "pause.list": () => [{ kind: "project", id: "proj_1", since: Date.now() }], "pause.set": () => ({ ok: true }),
      "privacy.get": () => settings, "privacy.set": () => settings,
    });
    fireEvent.click(await slot.findByText("Resume"));
    await waitFor(() => expect(calls(slot, "pause.set")[0]!.input).toEqual({ kind: "project", id: "proj_1", paused: false }));
    expect(slot.getByText(/Removes the saved conversation/)).toBeTruthy();
    fireEvent.click(slot.getByRole("switch", { name: "Also delete its saved copy from memory" }));
    await waitFor(() => expect(calls(slot, "privacy.set")[0]!.input).toEqual({ deleteOnDelete: false }));
  });

  it("saves rules one entry per line", async () => {
    const slot = await settingsPage("privacy", { "pause.list": () => [], "privacy.get": () => settings, "privacy.set": () => settings });
    fireEvent.change(await slot.findByLabelText("Skip these folders"), { target: { value: "/work/a/**\n\n/work/b/**" } });
    fireEvent.click(priv(slot).getByText("Save"));
    await waitFor(() => expect(calls(slot, "privacy.set")[0]!.input).toMatchObject({ denyPaths: ["/work/a/**", "/work/b/**"] }));
  });
});

describe("privacy edits", () => {
  const settings = { denyRemotes: [], denyPaths: [], patterns: [], deleteOnDelete: true, purgeConclusionsOnDelete: true };
  it("keeps typed text across refetches that return an unchanged value, and adopts a changed stored value when clean", async () => {
    let stored: { denyRemotes: string[]; denyPaths: string[]; patterns: string[]; deleteOnDelete: boolean; purgeConclusionsOnDelete: boolean } = { ...settings, denyRemotes: [], denyPaths: [], patterns: [] };
    const slot = await settingsPage("privacy", { "pause.list": () => [], "privacy.get": () => JSON.parse(JSON.stringify(stored)), "privacy.set": () => stored });
    const box = await slot.findByLabelText("Skip these folders") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "/work/typing" } });
    await slot.emitRealtime("changed", { what: "peers" });
    await waitFor(() => expect(calls(slot, "privacy.get").length).toBeGreaterThan(1));
    expect(box.value).toBe("/work/typing");
    // A different stored value never overwrites a dirty field.
    stored = { ...settings, denyPaths: ["/elsewhere"] };
    const before = calls(slot, "privacy.get").length;
    await slot.emitRealtime("changed", { what: "privacy" });
    await waitFor(() => expect(calls(slot, "privacy.get").length).toBeGreaterThan(before));
    expect(box.value).toBe("/work/typing");
    // Clean fields follow the stored value.
    fireEvent.change(box, { target: { value: "/elsewhere" } });
    stored = { ...settings, denyPaths: ["/later"] };
    await slot.emitRealtime("changed", { what: "privacy" });
    await waitFor(() => expect(box.value).toBe("/later"));
  });
});

describe("connection", () => {
  const conn = { preset: "self-hosted", baseUrl: "https://honcho.example.org", workspace: "hermes", peerName: "hermy", keySource: "config-file", keyLevel: "workspace-or-admin", warnings: ["bb workspace overrides the Honcho file setting."] };
  const base = {
    "connection.get": () => conn, health: () => health, "harness.state": () => harness(), "backfill.progress": () => ({ running: false, done: 0, total: 0 }),
  };

  it("shows the connection without a key and tests it", async () => {
    const slot = await settingsPage("server", { ...base, "settings.get": () => views(), "connection.test": () => ({ ok: true, latencyMs: 42 }) });
    expect((await slot.findByLabelText("Server address") as HTMLInputElement).value).toBe("https://honcho.example.org");
    expect(slot.getByText(/Key can use everything/)).toBeTruthy();
    expect(slot.getByText(/overrides the Honcho file setting/)).toBeTruthy();
    fireEvent.click(slot.getByText("Test connection"));
    expect(await slot.findByText("Connected · 42 ms")).toBeTruthy();
  });

  it("connect harnesses, hand over and undo call their own rpcs", async () => {
    const installed = harness({ claude: { hookInstalled: true, handedOver: true, pluginVersion: null } });
    let current = harness();
    const slot = await settingsPage("server", {
      ...base, "harness.state": () => current,
      "harness.connect": () => (current = installed), "harness.handOver": () => (current = installed), "harness.undo": () => current,
    });
    fireEvent.click(await slot.findByText("Turn on", { selector: "button" }));
    await waitFor(() => expect(calls(slot, "harness.connect")).toHaveLength(1));
    fireEvent.click(slot.getByText("Turn them off", { selector: "button" }));
    await waitFor(() => expect(calls(slot, "harness.handOver")).toHaveLength(1));
    expect(calls(slot, "harness.undo")).toHaveLength(0);
    fireEvent.click(await slot.findByLabelText("Undo turning off the old plugins"));
    await waitFor(() => expect(calls(slot, "harness.undo")).toHaveLength(1));
    fireEvent.click(await slot.findByLabelText("Undo turning on memory"));
    await waitFor(() => expect(calls(slot, "harness.undo")).toHaveLength(2));
    expect(calls(slot, "harness.undo").map((c) => c.input)).toEqual([{ step: "handOver" }, { step: "connect" }]);
  });

  it("dry-runs the backfill before it can start, then shows progress", async () => {
    let running = false;
    const slot = await settingsPage("server", {
      ...base,
      "backfill.progress": () => (running ? { running: true, done: 5, total: 20 } : { running: false, done: 0, total: 0 }),
      "backfill.dryRun": () => ({ threads: 3, messages: 20, tokens: 900, skippedAlreadyInHoncho: 1, reasoningMessages: 2 }),
      "backfill.start": () => { running = true; return { ok: true }; }, "backfill.stop": () => ({ ok: true }),
    });
    const start = await slot.findByText("Import", { selector: "button" });
    expect((start as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(slot.getByText("Check first"));
    const summary = await slot.findByLabelText("What an import would do");
    expect(within(summary).getByText("20")).toBeTruthy();
    fireEvent.click(slot.getByText("Import", { selector: "button" }));
    await waitFor(() => expect(calls(slot, "backfill.start")).toHaveLength(1));
    expect(await slot.findByRole("progressbar")).toBeTruthy();
    expect(await slot.findByText("Stop")).toBeTruthy();
  });
});

describe("privacy typing, saving and errors", () => {
  const settings = { denyRemotes: [], denyPaths: [], patterns: [], deleteOnDelete: true, purgeConclusionsOnDelete: true };
  const base = { "pause.list": () => [], "privacy.get": () => settings };

  it("typing makes no rpc call; only save does, and the test box only runs on its button", async () => {
    const slot = await settingsPage("privacy", { ...base, "privacy.set": () => ({ ...settings, patterns: ["a+"] }), "privacy.test": () => ({ text: "x", count: 0 }) });
    const rules = await slot.findByLabelText("Hide text matching");
    const tryBox = slot.getByLabelText("Text to try");
    await waitFor(() => expect(calls(slot, "privacy.get").length).toBeGreaterThan(0));
    const before = slot.inspection.rpcCalls.length;
    for (let i = 1; i <= 60; i++) {
      fireEvent.change(rules, { target: { value: "a".repeat(i) } });
      fireEvent.change(tryBox, { target: { value: "b".repeat(i) } });
    }
    expect(slot.inspection.rpcCalls.length).toBe(before);
    expect(calls(slot, "privacy.set")).toHaveLength(0);
    expect(calls(slot, "privacy.test")).toHaveLength(0);
    fireEvent.click(priv(slot).getByText("Save"));
    await waitFor(() => expect(calls(slot, "privacy.set")).toHaveLength(1));
    expect(calls(slot, "privacy.test")).toHaveLength(0);
  });

  it("says unsaved while dirty, then saved, and never unsaved again after a successful save", async () => {
    let stored = { ...settings };
    const slot = await settingsPage("privacy", {
      "pause.list": () => [], "privacy.get": () => stored,
      // the server tidies: trims and drops duplicates
      "privacy.set": (input: any) => (stored = { ...stored, ...input, denyPaths: [...new Set<string>(input.denyPaths)] }),
    });
    const box = await slot.findByLabelText("Skip these folders") as HTMLTextAreaElement;
    expect(slot.queryByText("Unsaved changes")).toBeNull();
    fireEvent.change(box, { target: { value: "/a/**\n/a/**\n\n" } });
    expect(slot.getByText("Unsaved changes")).toBeTruthy();
    fireEvent.click(priv(slot).getByText("Save"));
    expect(await slot.findByText("Saved")).toBeTruthy();
    await slot.emitRealtime("changed", { what: "privacy" });
    await waitFor(() => expect(calls(slot, "privacy.get").length).toBeGreaterThan(1));
    expect(slot.queryByText("Unsaved changes")).toBeNull();
    expect((priv(slot).getByText("Save") as HTMLButtonElement).disabled).toBe(true);
    expect(box.value).toBe("/a/**");
    // editing again flips it back
    fireEvent.change(box, { target: { value: "/b/**" } });
    expect(slot.getByText("Unsaved changes")).toBeTruthy();
  });

  it("shows a server error next to its line and keeps the text", async () => {
    const slot = await settingsPage("privacy", {
      ...base,
      "privacy.set": () => { throw new experimental_PluginRpcRefusal({ code: "invalid", message: "Not saved.", issues: [{ message: "this is not a valid pattern", path: ["patterns", 1] }] }); },
    });
    const box = await slot.findByLabelText("Hide text matching") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "ok+\n\nbad[(" } });
    fireEvent.click(priv(slot).getByText("Save"));
    const problem = await slot.findByText(/this is not a valid pattern/);
    expect(problem.closest("li")!.textContent).toContain("Line 3");
    expect(problem.closest("li")!.textContent).toContain("bad[(");
    expect(box.value).toBe("ok+\n\nbad[(");
    expect(box.getAttribute("aria-invalid")).toBe("true");
    expect(slot.getByText("One entry needs fixing")).toBeTruthy();
    // fixing the line clears its problem
    fireEvent.change(box, { target: { value: "ok+\n\nfine" } });
    expect(slot.queryByText(/this is not a valid pattern/)).toBeNull();
  });
});

describe("chat titles instead of ids", () => {
  it("shows the title of a paused chat and of a project, and links the chat", async () => {
    const slot = await settingsPage("privacy", {
      "pause.list": () => [{ kind: "thread", id: "thr_abc", since: Date.now() }, { kind: "project", id: "proj_1", since: Date.now() }],
      "privacy.get": () => ({ denyRemotes: [], denyPaths: [], patterns: [], deleteOnDelete: true, purgeConclusionsOnDelete: true }),
      "labels.get": () => ({ threads: { thr_abc: "Plan the migration" }, projects: { proj_1: "bb plugins" } }),
    });
    fireEvent.click(await slot.findByText("Plan the migration"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "thr_abc" });
    expect(await slot.findByText("bb plugins")).toBeTruthy();
    expect(slot.queryByText("thr_abc")).toBeNull();
  });
});

describe("import numbers say what will happen", () => {
  it("labels each dry-run figure", async () => {
    const slot = await settingsPage("server", {
      "connection.get": () => ({ preset: "cloud", baseUrl: "https://x", workspace: "w", peerName: "p", keySource: "none", keyLevel: "unknown", warnings: [] }),
      health: () => health, "harness.state": () => harness(), "backfill.progress": () => ({ running: false, done: 0, total: 0 }),
      "backfill.dryRun": () => ({ threads: 3, messages: 20, tokens: 900, skippedAlreadyInHoncho: 1, reasoningMessages: 2 }),
    });
    fireEvent.click(await slot.findByText("Check first"));
    const list = await slot.findByLabelText("What an import would do");
    for (const label of ["Chats it will save", "Messages it will save", "Already saved, skipped"]) expect(within(list).getByText(label)).toBeTruthy();
  });
});

const view = (patch: Partial<SettingView> & Pick<SettingView, "key">): SettingView => ({ label: patch.key, description: "", type: "string", value: null, source: "default", ...patch });
function views(patch: Partial<Record<string, Partial<SettingView>>> = {}): SettingView[] {
  return [
    view({ key: "preset", label: "Server type", type: "select", options: [{ value: "cloud", label: "Honcho cloud" }, { value: "self-hosted", label: "Your own server" }], value: "self-hosted" }),
    view({ key: "baseUrl", label: "Server address", value: "https://honcho.example.org", source: "config-file", fileValue: "https://honcho.example.org" }),
    view({ key: "workspace", label: "Workspace", value: "w2", source: "bb", fileValue: "hermes" }),
    view({ key: "peerName", label: "Your name", value: "hermy", source: "default" }),
    view({ key: "apiKey", label: "Server key", secret: true, isSet: true, source: "config-file" }),
    view({ key: "codexUseBbTools", label: "Give Codex bb's memory tools", type: "boolean", value: false, defaultValue: false }),
    view({ key: "hookBudgetMs", label: "Recall wait time (ms)", type: "number", value: 700, source: "bb", defaultValue: 400 }),
    view({ key: "captureRequiresSwitchover", label: "Save only after switch-over", type: "boolean", value: true, defaultValue: true }),
    view({ key: "backfillMessagesPerMinute", label: "Import speed (messages per minute)", type: "number", value: 300, defaultValue: 300 }),
  ].map((v) => ({ ...v, ...(patch[v.key] ?? {}) }));
}

describe("settings home", () => {
  const base = {
    "settings.get": () => views(), "connection.get": () => ({ preset: "self-hosted", baseUrl: "https://honcho.example.org", workspace: "w2", peerName: "hermy", keySource: "config-file", keyLevel: "unknown", warnings: [] }),
    health: () => health, "harness.state": () => harness(), "backfill.progress": () => ({ running: false, done: 0, total: 0 }),
    "keys.get": () => ({ source: "config-file", level: "workspace", workspace: "w2", activeWorkspace: "w2", expiresAt: null, notes: [] }),
    "pause.list": () => [], "privacy.get": () => ({ denyRemotes: [], denyPaths: [], patterns: [], deleteOnDelete: true, purgeConclusionsOnDelete: true }), "peers.list": () => [],
  };

  it("orders the sections, shows each value's source, and resets only bb changes", async () => {
    const slot = await settingsPage("", { ...base, "settings.reset": () => views({ workspace: { value: "hermes", source: "config-file" } }) });
    const regions = slot.getAllByRole("region").map((r) => r.getAttribute("aria-label"));
    expect(regions).toEqual(["Server and key", "Assistants", "Privacy", "Import", "Advanced"]);
    await slot.findByLabelText("Workspace", { selector: "#memory-setting-workspace" });
    const server = within(slot.getByRole("region", { name: "Server and key" }));
    expect(server.getAllByText("From ~/.honcho/config.json").length).toBeGreaterThan(0);
    expect(server.getByText("Changed in bb")).toBeTruthy();
    expect(server.getByText("hermes")).toBeTruthy(); // what the file says, beside a bb change
    expect(server.queryByLabelText("Reset Server address")).toBeNull();
    fireEvent.click(server.getByLabelText("Reset Workspace"));
    await waitFor(() => expect(calls(slot, "settings.reset")[0]!.input).toEqual({ key: "workspace" }));
    await waitFor(() => expect((slot.getByLabelText("Workspace", { selector: "#memory-setting-workspace" }) as HTMLInputElement).value).toBe("hermes"));
  });

  it("saves an edited value through settings.set", async () => {
    const slot = await settingsPage("server", { ...base, "settings.set": () => views({ peerName: { value: "kay", source: "bb" } }) });
    const name = await slot.findByLabelText("Your name") as HTMLInputElement;
    fireEvent.change(name, { target: { value: "kay" } });
    fireEvent.click(within(name.closest("form")!).getByText("Save"));
    await waitFor(() => expect(calls(slot, "settings.set")[0]!.input).toEqual({ key: "peerName", value: "kay" }));
    expect(await slot.findByLabelText("Reset Your name")).toBeTruthy();
  });

  it("keeps Advanced collapsed unless the subPath asks for it, and saves numbers as numbers", async () => {
    const closed = await settingsPage("", base);
    await closed.findByLabelText("Workspace", { selector: "#memory-setting-workspace" });
    expect((closed.getByRole("region", { name: "Advanced" }).querySelector("details") as HTMLDetailsElement).open).toBe(false);
    closed.lifecycle.unmount();
    const slot = renderSlot({ component: SettingsTab }, { subPath: "settings/advanced" }, { rpc: { ...base, "settings.set": () => views() } as never });
    const details = slot.getByRole("region", { name: "Advanced" }).querySelector("details") as HTMLDetailsElement;
    expect(details.open).toBe(true);
    const wait = await slot.findByLabelText("Recall wait time (ms)") as HTMLInputElement;
    fireEvent.change(wait, { target: { value: "900" } });
    fireEvent.click(within(wait.closest("form")!).getByText("Save"));
    await waitFor(() => expect(calls(slot, "settings.set")[0]!.input).toEqual({ key: "hookBudgetMs", value: 900 }));
    fireEvent.click(within(details).getByRole("switch", { name: "Save only after switch-over" }));
    await waitFor(() => expect(calls(slot, "settings.set")[1]!.input).toEqual({ key: "captureRequiresSwitchover", value: false }));
  });

  it("reads the section from a settings/<section> subPath", () => {
    expect(sectionFromSubPath("settings/privacy")).toBe("privacy");
    expect(sectionFromSubPath("settings/advanced")).toBe("advanced");
    expect(sectionFromSubPath("settings")).toBeNull();
    expect(sectionFromSubPath("settings/nope")).toBeNull();
    expect(sectionFromSubPath("groups/privacy")).toBeNull();
    expect(sectionFromSubPath(undefined)).toBeNull();
  });

  it("lists paused groups beside chats and projects, and resumes a group through groups.pause", async () => {
    const slot = await settingsPage("privacy", {
      ...base,
      "pause.list": () => [{ kind: "project", id: "proj_1", since: Date.now() }, { kind: "group", id: "client", since: Date.now() }],
      "labels.get": () => ({ threads: {}, projects: { proj_1: "bb plugins" } }), "groups.pause": () => ({ ok: true }),
    });
    const list = await slot.findByLabelText("Paused chats, projects and groups");
    expect(within(list).getByText("Group")).toBeTruthy();
    expect(within(list).getByText("client")).toBeTruthy();
    fireEvent.click(within(list).getByLabelText("Resume group client"));
    await waitFor(() => expect(calls(slot, "groups.pause")[0]!.input).toEqual({ group: "client", paused: false }));
    expect(calls(slot, "pause.set")).toHaveLength(0);
  });
});
