// Home: the Memory page's default tab. Status at the top, problems each with one fix, the interim
// setup checklist (Q58), then recent activity.
//
// Memory page subPaths this tab links to (the panel path is MEMORY_PATH, "memory"):
//   ""                      Home
//   "activity"              Home with the full activity list open (the old Activity tab)
//   "settings/<section>"    Settings, scrolled to one section: server, assistants, privacy, import, advanced
//   "groups", "memories"    the other tabs
// page.tsx maps the old tab ids (conclusions, peers, privacy, connection, keys) onto these.
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { RecentActivity } from "./activity";
import { useAction, useMemoryRpc, useRemote } from "./data";
import { LearningRow } from "./learning";
import { Button, Card, cx } from "./primitives";
import { fixAction, useServerPlan } from "./server";
import { checklistVisible, setupSteps, type Fix, type MemoryStatus, type SettingsSection } from "./status";
import { MEMORY_PATH } from "./thread";
import { useMemoryStatus } from "./use-status";

export const settingsSubPath = (section: SettingsSection) => `settings/${section}`;

const DOT: Record<MemoryStatus["state"], string> = {
  saving: "bg-primary", checking: "bg-muted-foreground", unavailable: "bg-warning", offline: "bg-destructive", login: "bg-destructive",
};

/** Runs one Fix. Every problem and checklist step goes through here, so a button always does the same thing. */
function useFix(refresh: () => void) {
  const nav = useBbNavigate();
  const rpc = useMemoryRpc();
  const action = useAction();
  // Server fixes that change something open their plan here; logs and the login open Settings › Server.
  const plans = useServerPlan(refresh);
  const run = (fix: Fix, after?: () => Promise<unknown>) => {
    switch (fix.kind) {
      case "server": fixAction(fix.action, {
        plan: plans.start,
        logs: () => nav.toPluginPanel(MEMORY_PATH, { subPath: settingsSubPath("server") }),
        settings: () => nav.toPluginPanel(MEMORY_PATH, { subPath: settingsSubPath("server") }),
      }); return;
      case "settings": nav.toPluginPanel(MEMORY_PATH, { subPath: settingsSubPath(fix.section) }); return;
      case "thread": nav.toThread(fix.threadId); return;
      case "flush": void action.run("flush", async () => { await rpc.call("capture.flush", {}); refresh(); }); return;
      case "connect": void action.run("connect", async () => { await rpc.call("harness.connect", {}); await after?.(); }); return;
      case "handOver": void action.run("handOver", async () => { await rpc.call("harness.handOver", {}); await after?.(); refresh(); }); return;
    }
  };
  return { run, busy: action.busy ?? plans.busy, error: action.error ?? plans.error, dialog: plans.dialog };
}

export function HomeTab({ section }: { section?: string | null }) {
  const { status, snapshot, refresh } = useMemoryStatus();
  const harness = useRemote("harness.state", {});
  const backfill = useRemote("backfill.progress", {}, { onActivity: (a) => a.kind === "upload" });
  const fix = useFix(() => refresh());
  const steps = setupSteps({ test: snapshot.test, harness: harness.data, backfill: backfill.data });
  return (
    <div className="space-y-5">
      <Card className="space-y-3 p-3">
        <p role="status" className="flex items-center gap-2 text-sm font-medium leading-5">
          <span aria-hidden="true" className={cx("size-2 shrink-0 rounded-full", DOT[status.state])} />
          {status.line}
        </p>
        <LearningRow learning={snapshot.learning} onChanged={() => refresh(["learning"])} />
      </Card>

      {status.problems.length ? (
        <section aria-label="Problems" className="space-y-2">
          {status.problems.map((p) => (
            <Card key={p.id} className="flex items-center gap-3 px-3 py-2">
              <p className={cx("min-w-0 flex-1 text-sm leading-5", p.tone === "critical" && "text-destructive")}>{p.sentence}</p>
              <Button disabled={fix.busy !== null} onClick={() => fix.run(p.fix)}>{p.fix.label}</Button>
            </Card>
          ))}
        </section>
      ) : null}
      {fix.error ? <p role="alert" className="text-xs text-destructive">{fix.error}</p> : null}
      {fix.dialog}

      {checklistVisible(steps) ? (
        <section aria-label="Set up memory" className="space-y-2">
          <h2 className="text-sm font-medium leading-5">Set up memory</h2>
          <Card className="divide-y divide-border">
            {steps.map((step) => (
              <div key={step.id} className="flex items-center gap-3 px-3 py-2">
                <span aria-hidden="true" className={cx("size-2 shrink-0 rounded-full", step.done ? "bg-primary" : "border border-muted-foreground")} />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm leading-5">{step.title}</span>
                  <span className="block text-xs text-muted-foreground">{step.done === null ? "Checking…" : step.done ? "Done" : "Not done yet"}</span>
                </span>
                {step.done === false ? (
                  <Button disabled={fix.busy !== null} onClick={() => fix.run(step.fix, () => harness.refetch())}>{fix.busy === step.fix.kind ? "Working…" : step.fix.label}</Button>
                ) : null}
              </div>
            ))}
          </Card>
        </section>
      ) : null}

      <RecentActivity initiallyAll={section === "activity"} />
    </div>
  );
}

/** The page title bar: the same short status as Home's top line. */
export function MemoryHeader(_props: PluginNavPanelProps) {
  const { status } = useMemoryStatus();
  return <span className="truncate text-xs text-muted-foreground" title="Memory status">{status.line}</span>;
}
