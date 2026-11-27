// "Your server" in Settings › Server (Q63-Q67): the server bb looks after over SSH, its services,
// problems with one fix each, logs, and the planned changes. PlanDialog and RunLog are shared: every
// server change (restart, backup, update, models, keys, migration) shows its plan and live log here.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useRealtime } from "@get-bb/plugin-sdk/app";
import type { ChangePlan, ChangeRun, ServerLogs, ServerProblem, ServiceState, StepLog } from "../lib/server/types";
import { roleWords } from "../lib/server/status";
import { activeInterval, useAction, useMemoryRpc, useRemote } from "./data";
import { Badge, Button, Card, cx, inputClass, type Tone } from "./primitives";
import { RotateKeys } from "./rotate-keys";
import { ServerModels } from "./server-models";
import { Backups, MoveToStandard, SetUpServer, UndoMove } from "./server-setup";

const LAYOUT_WORDS = { "native-systemd": "systemd services", podman: "podman containers", none: "no Honcho server found" } as const;
const STATE_WORDS: Record<ServiceState["active"], { label: string; tone: Tone }> = {
  active: { label: "Running", tone: "good" }, activating: { label: "Starting", tone: "warn" }, inactive: { label: "Stopped", tone: "neutral" },
  failed: { label: "Failed", tone: "bad" }, unknown: { label: "Unknown", tone: "neutral" },
};
/** Timer jobs: "stopped" between runs is normal. */
const TIMER_ROLES = new Set<ServiceState["role"]>(["health", "update"]);
const STEP_WORDS: Record<StepLog["status"], { label: string; tone: Tone }> = {
  pending: { label: "Waiting", tone: "neutral" }, running: { label: "Running", tone: "warn" }, done: { label: "Done", tone: "good" },
  failed: { label: "Failed", tone: "bad" }, skipped: { label: "Skipped", tone: "neutral" },
};

function bytes(n: number): string {
  const g = n / 1024 ** 3;
  return g >= 10 ? `${Math.round(g)} GB` : g >= 1 ? `${g.toFixed(1)} GB` : `${Math.round(n / 1024 ** 2)} MB`;
}

/** The run's status in one line. */
export function runLine(run: ChangeRun): string {
  switch (run.status) {
    case "running": return "Working…";
    case "done": return "Finished.";
    case "rolled-back": return `It didn't work, so it was undone.${run.error ? ` ${run.error}` : ""}`;
    case "failed": return `It didn't work.${run.error ? ` ${run.error}` : ""}`;
  }
}

/** Each step of a run with its state and log. Pass the plan for the step titles. */
export function RunLog({ run, plan }: { run: ChangeRun; plan?: ChangePlan | null }) {
  const title = (id: string) => plan?.steps.find((s) => s.id === id)?.title ?? (id === "rollback" ? "Undo the change" : id);
  return (
    <div className="space-y-2" aria-label="Change log">
      <p role="status" className={cx("text-sm leading-5", (run.status === "failed" || run.status === "rolled-back") && "text-destructive")}>{runLine(run)}</p>
      <ol className="space-y-1.5">
        {run.steps.map((step) => (
          <li key={step.stepId} className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 text-sm leading-5">{title(step.stepId)}</span>
              <Badge tone={STEP_WORDS[step.status].tone}>{STEP_WORDS[step.status].label}</Badge>
            </div>
            {step.output ? <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-muted px-2 py-1.5 font-mono text-xs text-muted-foreground">{step.output}</pre> : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

/**
 * A planned change: its steps, what is saved first, how it's undone, the typed confirmation when the
 * plan asks for one, then the live step log. Cancel drops the plan; Stop asks a running change to stop.
 */
export function PlanDialog({ plan, onClose, after }: { plan: ChangePlan; onClose(): void; after?(plan: ChangePlan, run: ChangeRun): ReactNode }) {
  const rpc = useMemoryRpc();
  const [run, setRun] = useState<ChangeRun | null>(null);
  const [typed, setTyped] = useState("");
  const { busy, error, run: act } = useAction();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.scrollIntoView?.({ block: "nearest" }); }, []);

  const refresh = useCallback(async () => {
    try { setRun(await rpc.call("server.run", { planId: plan.id })); } catch { /* keep the last state */ }
  }, [rpc, plan.id]);
  const running = run?.status === "running";
  useEffect(() => {
    if (!running) return;
    // The engine pushes "changed" {what: "server"} as steps log; this is the fallback, only while active.
    return activeInterval(() => void refresh(), 5_000);
  }, [running, refresh]);
  useRealtime("changed", (payload) => { if (running && (payload as { what?: string } | null)?.what === "server") void refresh(); });

  const needsText = plan.confirmText !== null;
  const ready = !needsText || typed.trim() === plan.confirmText;
  const inputId = `server-plan-confirm-${plan.id}`;
  return (
    <div ref={ref} role="dialog" aria-label={plan.title}>
      <Card className="space-y-3 p-3">
        <h3 className="text-sm font-medium leading-5">{plan.title}</h3>
        {run ? <RunLog run={run} plan={plan} /> : (
          <>
            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">What happens</p>
              <ol className="list-decimal space-y-1 pl-5">
                {plan.steps.map((s) => (
                  <li key={s.id} className="text-sm leading-5">
                    {s.title}
                    {s.detail ? <span className="block text-xs text-muted-foreground">{s.detail}</span> : null}
                  </li>
                ))}
              </ol>
            </div>
            <div className="space-y-0.5">
              <p className="text-xs text-muted-foreground">Saved first</p>
              <p className="text-sm leading-5">{plan.backup ?? "Nothing needs saving first."}</p>
            </div>
            {plan.rollback ? (
              <div className="space-y-0.5">
                <p className="text-xs text-muted-foreground">If it fails</p>
                <p className="text-sm leading-5">{plan.rollback}</p>
              </div>
            ) : null}
            {needsText ? (
              <div className="space-y-1">
                <label htmlFor={inputId} className="block text-xs text-muted-foreground">Type <span className="font-mono text-foreground">{plan.confirmText}</span> to go ahead</label>
                <input id={inputId} className={cx(inputClass, "font-mono")} value={typed} autoComplete="off" spellCheck={false} onChange={(e) => setTyped(e.target.value)} />
              </div>
            ) : null}
          </>
        )}
        {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
        {run && run.status === "done" && after ? after(plan, run) : null}
        <div className="flex flex-wrap items-center gap-2">
          {!run ? (
            <>
              <Button disabled={busy !== null || !ready} onClick={() => void act("confirm", async () => { setRun(await rpc.call("server.confirm", { planId: plan.id, ...(needsText ? { typed } : {}) })); })}>
                {busy === "confirm" ? "Starting…" : "Start"}
              </Button>
              <Button variant="ghost" disabled={busy !== null} onClick={() => void act("cancel", async () => { await rpc.call("server.cancel", { planId: plan.id }).catch(() => undefined); onClose(); })}>Cancel</Button>
            </>
          ) : running ? (
            <Button variant="danger" disabled={busy !== null} onClick={() => void act("stop", async () => { await rpc.call("server.cancel", { planId: plan.id }); await refresh(); })}>{busy === "stop" ? "Stopping…" : "Stop"}</Button>
          ) : (
            <Button onClick={onClose}>Close</Button>
          )}
        </div>
      </Card>
    </div>
  );
}

/**
 * Opens a plan for one kind of change; render `dialog` where it should show. `target` names another
 * server (setting up a new one); `after` renders under a finished run (the set-up's "Use it" offer).
 */
export function useServerPlan(onClosed?: () => void, after?: (plan: ChangePlan, run: ChangeRun) => ReactNode) {
  const rpc = useMemoryRpc();
  const [plan, setPlan] = useState<ChangePlan | null>(null);
  const { busy, error, run } = useAction();
  const start = (kind: ChangePlan["kind"], input: unknown = {}, target?: string) => void run(`plan:${kind}`, async () => { setPlan(await rpc.call("server.plan", target ? { kind, input, target } : { kind, input })); });
  const dialog = plan ? <PlanDialog key={plan.id} plan={plan} after={after} onClose={() => { setPlan(null); onClosed?.(); }} /> : null;
  return { start, dialog, busy, error, open: plan !== null };
}

/** Runs a problem's fix action: `restart:<role>`, `upgrade`, `backup`, `logs:<role>` or `settings`. */
export function fixAction(action: string, handlers: { plan(kind: ChangePlan["kind"], input?: unknown): void; logs(role: ServiceState["role"]): void; settings(): void }) {
  const [verb, arg] = action.split(":");
  if (verb === "restart") handlers.plan("restart", { role: arg ?? "all" });
  else if (verb === "upgrade") handlers.plan("upgrade");
  else if (verb === "backup") handlers.plan("backup");
  else if (verb === "logs" && arg) handlers.logs(arg as ServiceState["role"]);
  else handlers.settings();
}

function LogsViewer({ role, onClose }: { role: ServiceState["role"]; onClose(): void }) {
  const rpc = useMemoryRpc();
  const [logs, setLogs] = useState<ServerLogs | null>(null);
  const { busy, error, run } = useAction();
  const load = useCallback(() => void run("logs", async () => { setLogs(await rpc.call("server.logs", { role, lines: 200 })); }), [rpc, role, run]);
  useEffect(() => { load(); }, [load]);
  return (
    <section aria-label={`Logs: ${roleWords(role)}`} className="space-y-2">
      <div className="flex items-center gap-2">
        <h4 className="min-w-0 flex-1 text-sm leading-5">Logs: {roleWords(role).replace(/^The /, "the ")}{logs ? <span className="text-xs text-muted-foreground"> · {logs.unit} · last {logs.lines} lines</span> : null}</h4>
        <Button variant="ghost" disabled={busy !== null} onClick={load}>{busy ? "Loading…" : "Refresh"}</Button>
        <Button variant="ghost" onClick={onClose}>Hide logs</Button>
      </div>
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      {logs ? <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-md bg-muted px-2 py-1.5 font-mono text-xs">{logs.text || "Nothing logged yet."}</pre> : null}
      {logs?.redactions ? <p className="text-xs text-muted-foreground">{logs.redactions} hidden for privacy.</p> : null}
    </section>
  );
}

function ProblemRow({ problem, onFix, busy }: { problem: ServerProblem; onFix(action: string): void; busy: boolean }) {
  return (
    <div className="flex items-center gap-3 px-3 py-2">
      <p className={cx("min-w-0 flex-1 text-sm leading-5", problem.tone === "critical" && "text-destructive")}>{problem.text}</p>
      {problem.fix ? <Button disabled={busy} onClick={() => onFix(problem.fix!.action)}>{problem.fix.label}</Button> : null}
    </div>
  );
}

/** The server bb looks after: shown under the server settings once a server login is set. */
export function YourServer() {
  const rpc = useMemoryRpc();
  const remote = useRemote("server.get", {});
  const plans = useServerPlan(() => void remote.refetch());
  const probe = useAction();
  const [logsFor, setLogsFor] = useState<ServiceState["role"] | null>(null);
  const [modelsOpen, setModelsOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const view = remote.data;

  if (!view) {
    return remote.error ? <p className="text-xs text-muted-foreground">Your server: {remote.error}</p> : null;
  }
  if (!view.target) {
    return (
      <section aria-label="Your server" className="space-y-2">
        <p className="text-xs text-muted-foreground">Fill in Server login (SSH) above and bb shows your Honcho server here: its services, problems and logs, and it can restart, back up and update it.</p>
        <SetUpServer onDone={() => void remote.refetch()} />
      </section>
    );
  }
  const p = view.profile;
  const fix = (action: string) => fixAction(action, {
    plan: plans.start,
    logs: (role) => setLogsFor(role),
    settings: () => document.getElementById("memory-setting-serverSsh")?.focus(),
  });
  const busy = plans.busy !== null || plans.open || view.running !== null;
  const facts = p ? [p.hostname, LAYOUT_WORDS[p.layout], p.honchoVersion ? `Honcho ${p.honchoVersion}` : null].filter(Boolean).join(" · ") : view.target;

  return (
    <section aria-label="Your server" className="space-y-2">
      <div className="flex items-center gap-2">
        <h3 className="min-w-0 flex-1 text-sm font-medium leading-5">Your server <span className="text-xs font-normal text-muted-foreground">· {facts}</span></h3>
        <Button variant="ghost" disabled={probe.busy !== null} onClick={() => void probe.run("probe", async () => { await rpc.call("server.probe", {}); await remote.refetch(); })}>{probe.busy ? "Checking…" : "Check again"}</Button>
      </div>
      {probe.error ? <p role="alert" className="text-xs text-destructive">{probe.error}</p> : null}

      {view.problems.length ? (
        <Card className="divide-y divide-border" >
          {view.problems.map((problem) => <ProblemRow key={`${problem.kind}:${problem.role ?? ""}`} problem={problem} busy={busy} onFix={fix} />)}
        </Card>
      ) : p && p.layout !== "none" ? <p className="text-xs text-muted-foreground">No problems found.</p> : null}

      {p?.layout === "none" ? <p className="text-xs text-muted-foreground">bb logged in as {p.user ?? "this user"} on {p.hostname} but found no Honcho server there.</p> : null}

      {p && p.services.length ? (
        <Card className="divide-y divide-border">
          {p.services.map((s) => {
            const state = TIMER_ROLES.has(s.role) && s.active === "inactive" ? { label: "Waiting for its next run", tone: "neutral" as Tone } : STATE_WORDS[s.active];
            return (
              <div key={s.unit} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <span className="min-w-0 flex-1">
                  <span className="block text-sm leading-5">{roleWords(s.role).replace(/^The /, "").replace(/^./, (c) => c.toUpperCase())}</span>
                  <span className="block font-mono text-xs text-muted-foreground">{s.unit}{s.enabled === false ? " · won't start with the server" : ""}</span>
                </span>
                <Badge tone={state.tone}>{state.label}</Badge>
                {s.scope ? <Button variant="ghost" onClick={() => setLogsFor(logsFor === s.role ? null : s.role)}>{logsFor === s.role ? "Hide logs" : "Logs"}</Button> : null}
                {s.scope && !TIMER_ROLES.has(s.role) ? <Button variant="ghost" disabled={busy} onClick={() => plans.start("restart", { role: s.role })}>Restart</Button> : null}
              </div>
            );
          })}
        </Card>
      ) : null}

      {p && p.layout !== "none" ? (
        <ul className="space-y-0.5">
          {p.diskFreeBytes !== null ? <li className="text-xs text-muted-foreground">Disk: {bytes(p.diskFreeBytes)} free{p.diskTotalBytes ? ` of ${bytes(p.diskTotalBytes)}` : ""}{p.diskPath ? ` on ${p.diskPath}` : ""}</li> : null}
          {p.queue ? <li className="text-xs text-muted-foreground">Processing: {p.queue.pending ?? "?"} waiting, {p.queue.failed ?? "?"} failed{p.queue.historicalFailed ? ` (and ${p.queue.historicalFailed.toLocaleString("en-US")} older failures kept for review)` : ""}</li> : null}
          {p.updater ? <li className="text-xs text-muted-foreground">Automatic updates: {p.updater.enabled ? "on" : "off"}</li> : null}
        </ul>
      ) : null}

      {logsFor ? <LogsViewer key={logsFor} role={logsFor} onClose={() => setLogsFor(null)} /> : null}

      {p && p.layout !== "none" ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={busy} onClick={() => plans.start("restart", { role: "all" })}>Restart</Button>
          <Button disabled={busy} onClick={() => plans.start("backup")}>Back up now</Button>
          <Button disabled={busy} onClick={() => plans.start("upgrade")}>Update</Button>
        </div>
      ) : null}
      {p?.layout === "native-systemd" ? <MoveToStandard profile={p} busy={busy} start={plans.start} /> : null}
      {p?.layout === "podman" && p.podman?.nativeKept ? <UndoMove busy={busy} start={plans.start} /> : null}
      {p && (p.layout === "native-systemd" || p.layout === "podman") ? <Backups busy={busy} start={plans.start} /> : null}
      {plans.error ? <p role="alert" className="text-xs text-destructive">{plans.error}</p> : null}
      {plans.dialog}
      {view.running && !plans.open ? <Card className="p-3"><RunLog run={view.running} /></Card> : null}
      {p && (p.layout === "native-systemd" || p.layout === "podman") ? (
        <>
          {/* Mounted only while open: the models screen reads the server over SSH. */}
          <details className="space-y-3" onToggle={(e) => setModelsOpen((e.currentTarget as HTMLDetailsElement).open)}><summary className="cursor-pointer text-sm font-medium leading-5">Models</summary>{modelsOpen ? <div className="pt-3"><ServerModels /></div> : null}</details>
          <details className="space-y-3" onToggle={(e) => setAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)}><summary className="cursor-pointer text-sm font-medium leading-5">Advanced</summary>{advancedOpen ? <div className="pt-3"><RotateKeys /></div> : null}</details>
        </>
      ) : null}
    </section>
  );
}
