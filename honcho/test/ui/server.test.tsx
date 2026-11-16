// @vitest-environment jsdom
// "Your server" (Q63-Q67): services, problems with one fix each, logs, and the plan → confirm → live log flow.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { experimental_PluginRpcRefusal } from "@get-bb/plugin-sdk";
import type { ChangePlan, ChangeRun, ServerView } from "../../lib/server/types";
import { serverProblems } from "../../lib/server/status";
import { PlanDialog, RunLog, YourServer } from "../../ui/server";
import { badgeFor, deriveProblems, deriveStatus, type Snapshot } from "../../ui/status";
import { nativeProfile } from "../server/fakes";

afterEach(cleanup);

const view = (patch: Partial<ServerView> = {}): ServerView => {
  const profile = nativeProfile();
  profile.services = profile.services.map((s) => (s.role === "deriver" ? { ...s, active: "failed" } : s));
  return { target: "root@srv1", profile, problems: serverProblems(profile), error: null, running: null, ...patch };
};
const plan = (patch: Partial<ChangePlan> = {}): ChangePlan => ({
  id: "plan_1", kind: "restart", title: "Restart the background processor",
  steps: [{ id: "restart:honcho-deriver.service", title: "Restart honcho-deriver.service" }, { id: "check", title: "Check that it's running", detail: "Each service is active." }],
  backup: null, rollback: "Nothing to undo: a restart changes no files or settings.", confirmText: null,
  createdAt: "2026-11-16T10:00:00.000Z", expiresAt: "2026-11-16T10:10:00.000Z", ...patch,
});
const run = (patch: Partial<ChangeRun> = {}): ChangeRun => ({
  planId: "plan_1", status: "running", startedAt: "2026-11-16T10:00:01.000Z", endedAt: null,
  steps: [{ stepId: "restart:honcho-deriver.service", status: "done", output: "restarting honcho-deriver.service" }, { stepId: "check", status: "running", output: "" }], ...patch,
});

type Rpc = Record<string, (input: any) => unknown>;
const mount = (rpc: Rpc) => renderSlot({ component: YourServer }, {}, { rpc: rpc as never });
type Slot = Awaited<ReturnType<typeof mount>>;
const calls = (slot: Slot, method: string) => slot.inspection.rpcCalls.filter((c) => c.method === method);

describe("YourServer", () => {
  it("explains the setting when no server is managed", async () => {
    const slot = await mount({ "server.get": () => ({ target: "", profile: null, problems: [], error: null, running: null }) });
    expect(await slot.findByText(/Fill in Server login \(SSH\) above/)).toBeTruthy();
  });

  it("shows the layout, version, services with their state, disk and the problems", async () => {
    const slot = await mount({ "server.get": () => view() });
    expect(await slot.findByText(/srv1 · systemd services · Honcho 3.6.1/)).toBeTruthy();
    expect(slot.getByText("The background processor isn't running (honcho-deriver.service).")).toBeTruthy();
    expect(slot.getByText("honcho-api.service")).toBeTruthy();
    expect(slot.getAllByText("Failed").length).toBe(1);
    expect(slot.getAllByText("Waiting for its next run").length).toBe(2); // the health check and updater timers
    expect(slot.getByText("Disk: 100 GB free of 200 GB on /var/lib/pgsql")).toBeTruthy();
    expect(slot.getByText("Automatic updates: on")).toBeTruthy();
  });

  it("runs a problem's fix as a plan: steps first, then Start, then the live log", async () => {
    let current = run();
    const slot = await mount({
      "server.get": () => view(),
      "server.plan": () => plan(),
      "server.confirm": () => current,
      "server.run": () => current,
    });
    fireEvent.click(await slot.findByText("Restart it"));
    await waitFor(() => expect(calls(slot, "server.plan")[0]!.input).toEqual({ kind: "restart", input: { role: "deriver" } }));
    const dialog = await slot.findByRole("dialog", { name: "Restart the background processor" });
    expect(within(dialog).getByText("Check that it's running")).toBeTruthy();
    expect(within(dialog).getByText("Nothing needs saving first.")).toBeTruthy();
    expect(within(dialog).getByText("Nothing to undo: a restart changes no files or settings.")).toBeTruthy();
    fireEvent.click(within(dialog).getByText("Start"));
    await waitFor(() => expect(calls(slot, "server.confirm")[0]!.input).toEqual({ planId: "plan_1" }));
    expect(await within(dialog).findByText("Working…")).toBeTruthy();
    expect(within(dialog).getByText("restarting honcho-deriver.service")).toBeTruthy();
    current = run({ status: "done", endedAt: "2026-11-16T10:00:09.000Z", steps: [{ stepId: "restart:honcho-deriver.service", status: "done", output: "" }, { stepId: "check", status: "done", output: "all units active" }] });
    await slot.emitRealtime("changed", { what: "server" });
    expect(await within(dialog).findByText("Finished.")).toBeTruthy();
    fireEvent.click(within(dialog).getByText("Close"));
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  });

  it("shows a plan's refusal in plain words", async () => {
    const slot = await mount({
      "server.get": () => view(),
      "server.plan": () => { throw new experimental_PluginRpcRefusal({ code: "invalid", message: "This server has no update command of its own." }); },
    });
    fireEvent.click(await slot.findByText("Update"));
    expect(await slot.findByText("This server has no update command of its own.")).toBeTruthy();
  });

  it("opens one service's logs", async () => {
    const slot = await mount({
      "server.get": () => view(),
      "server.logs": () => ({ role: "api", unit: "honcho-api.service", text: "started [REDACTED]", lines: 1, redactions: 1 }),
    });
    fireEvent.click((await slot.findAllByText("Logs"))[0]!);
    await waitFor(() => expect(calls(slot, "server.logs")[0]!.input).toEqual({ role: "api", lines: 200 }));
    expect(await slot.findByText("started [REDACTED]")).toBeTruthy();
    expect(slot.getByText("1 hidden for privacy.")).toBeTruthy();
  });
});

describe("PlanDialog", () => {
  it("asks for the typed confirmation before it starts", async () => {
    const slot = await renderSlot({ component: PlanDialog }, { plan: plan({ title: "Rotate all keys", confirmText: "srv1", backup: "The env file." }), onClose: () => undefined }, { rpc: { "server.confirm": () => run(), "server.run": () => run() } as never });
    const start = slot.getByText("Start").closest("button")!;
    expect(start.disabled).toBe(true);
    fireEvent.change(slot.getByLabelText(/to go ahead/), { target: { value: "srv" } });
    expect(start.disabled).toBe(true);
    fireEvent.change(slot.getByLabelText(/to go ahead/), { target: { value: "srv1" } });
    expect(start.disabled).toBe(false);
    expect(slot.getByText("The env file.")).toBeTruthy();
    fireEvent.click(start);
    await waitFor(() => expect(slot.inspection.rpcCalls.find((c) => c.method === "server.confirm")!.input).toEqual({ planId: "plan_1", typed: "srv1" }));
  });

  it("cancel drops the plan and closes", async () => {
    let closed = false;
    const slot = await renderSlot({ component: PlanDialog }, { plan: plan(), onClose: () => { closed = true; } }, { rpc: { "server.cancel": () => ({ ok: true, run: null }) } as never });
    fireEvent.click(slot.getByText("Cancel"));
    await waitFor(() => expect(closed).toBe(true));
    expect(slot.inspection.rpcCalls.find((c) => c.method === "server.cancel")!.input).toEqual({ planId: "plan_1" });
  });
});

describe("RunLog", () => {
  it("says when a change was undone, and names the undo step", async () => {
    const slot = await renderSlot({ component: RunLog }, { run: run({ status: "rolled-back", error: "The updater stopped (exit 2).", steps: [{ stepId: "update", status: "failed", output: "refused" }, { stepId: "rollback", status: "done", output: "put back" }] }) }, {});
    expect(slot.getByText("It didn't work, so it was undone. The updater stopped (exit 2).")).toBeTruthy();
    expect(slot.getByText("Undo the change")).toBeTruthy();
  });
});

describe("server problems on Home", () => {
  const healthy = { oldestPendingAt: null, queued: 0, authFailing: false, tripwire: null };
  const snap = (server: ServerView | null): Snapshot => ({ health: healthy, healthError: null, test: { ok: true, latencyMs: 5 }, learning: { pending: 0, inProgress: 0, lastRun: null }, server });

  it("lists each with its one fix, and raises the sidebar dot", () => {
    const problems = deriveProblems(snap(view()), 0);
    expect(problems).toEqual([{ id: "server:service-down:deriver", tone: "critical", sentence: "The background processor isn't running (honcho-deriver.service).", fix: { kind: "server", label: "Restart it", action: "restart:deriver" } }]);
    expect(badgeFor(deriveStatus(snap(view()), 0))).toEqual({ tone: "critical", label: "Memory: The background processor isn't running (honcho-deriver.service)." });
    expect(deriveProblems(snap(null), 0)).toEqual([]);
  });

  it("sends a problem without a fix to the server settings", () => {
    const low = view({ problems: [{ kind: "low-disk", tone: "warning", text: "Low on disk.", fix: null }] });
    expect(deriveProblems(snap(low), 0)[0]!.fix).toEqual({ kind: "settings", label: "Open server settings", section: "server" });
  });
});
