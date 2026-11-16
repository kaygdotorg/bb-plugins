import { useEffect, useState } from "react";
import type { HarnessState, RpcMethods } from "../lib/contract";
import { useAction, useLabels, useMemoryRpc, useNow, useRemote } from "./data";
import { ago, plural } from "./format";
import { ThreadLink } from "./links";
import { Badge, Button, Card, Loading, Offline, Progress, Section } from "./primitives";
import { SettingsTab } from "./settings";

const KEY_LEVEL = { "workspace-or-admin": "Key can use everything", restricted: "Key has limited access, some tools are off", unknown: "Key not checked yet" } as const;

/** The old honcho plugin saved into one chat after bb took over. Says what to expect and links the chat. */
function OldPluginNotice({ message }: { message: string }) {
  const id = message.match(/thread (\S+)$/)?.[1] ?? null;
  const labels = useLabels(id ? [id] : []);
  return (
    <span className="inline-flex items-center gap-1.5 rounded-md bg-destructive/15 px-2 py-0.5 text-xs text-destructive">
      <span>The old Honcho plugin is still saving one chat. It stops by itself after that chat restarts.</span>
      {id ? <ThreadLink id={id} title={labels.thread(id)} className="text-xs text-destructive underline" /> : null}
    </span>
  );
}

/** Connection test, key access, warnings and saving health. The values themselves are setting rows. */
export function ServerHealth() {
  const rpc = useMemoryRpc();
  const conn = useRemote("connection.get", {});
  const health = useRemote("health", {});
  const now = useNow();
  const { busy, run } = useAction();
  const [test, setTest] = useState<{ ok: boolean; latencyMs: number | null; error?: string } | null>(null);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={busy !== null} onClick={() => void run("test", async () => { setTest(await rpc.call("connection.test", {})); await conn.refetch(); })}>{busy === "test" ? "Testing…" : "Test connection"}</Button>
        {test ? (
          <span role="status" className={`text-xs ${test.ok ? "text-muted-foreground" : "text-destructive"}`}>
            {test.ok ? `Connected${test.latencyMs !== null ? ` · ${test.latencyMs} ms` : ""}` : `Can't connect · ${test.error ?? "failed"}`}
          </span>
        ) : null}
        {conn.data ? <span className="text-xs text-muted-foreground">{KEY_LEVEL[conn.data.keyLevel]}</span> : null}
      </div>
      {conn.data === null && conn.error ? <Offline message={conn.error} onRetry={() => void conn.refetch()} /> : null}
      {conn.data?.warnings.length ? (
        <ul className="space-y-0.5" aria-label="Warnings">
          {conn.data.warnings.map((w) => <li key={w} className="text-xs text-warning">{w}</li>)}
        </ul>
      ) : null}
      {health.data ? (
        <div className="flex flex-wrap items-center gap-1.5" aria-label="Health">
          <Badge>{plural(health.data.queued, "message")} waiting to be saved</Badge>
          <Badge tone={health.data.oldestPendingAt ? "warn" : "neutral"}>{health.data.oldestPendingAt ? `Oldest has waited ${ago(health.data.oldestPendingAt, now).replace(" ago", "")}` : "Nothing waiting"}</Badge>
          <Badge tone={health.data.authFailing ? "bad" : "good"}>{health.data.authFailing ? "Login rejected" : "Login works"}</Badge>
          {health.data.tripwire ? <OldPluginNotice message={health.data.tripwire} /> : null}
        </div>
      ) : null}
    </div>
  );
}

function Step({ title, text, badges, action }: { title: string; text: string; badges: React.ReactNode; action: React.ReactNode }) {
  return (
    <div className="space-y-1.5 px-3 py-2.5">
      <div className="flex items-center gap-2">
        <span className="text-sm font-medium leading-5">{title}</span>
        <span className="flex flex-1 flex-wrap items-center gap-1">{badges}</span>
        {action}
      </div>
      <p className="text-xs text-muted-foreground">{text}</p>
    </div>
  );
}

/** Settings › Assistants: let Claude Code and Codex use memory, and turn the old plugins off. */
export function AssistantSetup() {
  const rpc = useMemoryRpc();
  const state = useRemote("harness.state", {});
  const { busy, error, run } = useAction();
  const [fresh, setFresh] = useState<HarnessState | null>(null);
  useEffect(() => { if (state.data) setFresh(null); }, [state.data]);
  const s = fresh ?? state.data;
  const call = (name: "harness.connect" | "harness.handOver") => void run(name, async () => { setFresh(await rpc.call(name, {})); await state.refetch(); });
  const undo = (step: "connect" | "handOver") => void run(`undo-${step}`, async () => { setFresh(await rpc.call("harness.undo", { step })); await state.refetch(); });
  const yes = (on: boolean, word: string, off: string) => <Badge tone={on ? "good" : "neutral"}>{on ? word : off}</Badge>;
  return (
    <Section title="On this computer" hint={s ? `${s.machineId}` : undefined}>
      {s === null ? (
        state.error ? <Offline message={state.error} onRetry={() => void state.refetch()} /> : <Loading what="assistant setup" />
      ) : (
        <Card className="divide-y divide-border">
          <Step
            title="Let assistants use memory"
            text="Adds a small helper to Claude Code and Codex so they get memory from bb. It does nothing outside bb chats."
            badges={<>{yes(s.claude.hookInstalled, "Claude Code: on", "Claude Code: off")}{yes(s.codex.hookInstalled, "Codex: on", "Codex: off")}{s.codex.trusted === false ? <Badge tone="warn" title="Codex asks you to approve new helpers. Open Codex once and approve it">Codex needs your approval</Badge> : null}</>}
            action={<>
              <Button variant="ghost" aria-label="Undo turning on memory" disabled={busy !== null || (!s.claude.hookInstalled && !s.codex.hookInstalled)} onClick={() => undo("connect")}>Undo</Button>
              <Button disabled={busy !== null} onClick={() => call("harness.connect")}>Turn on</Button>
            </>}
          />
          <Step
            title="Stop the old Honcho plugins"
            text="Turns off the old Honcho add-ons for Claude Code and Codex on this computer, so bb is the only thing saving to memory. Your settings are backed up first."
            badges={<>{yes(s.claude.handedOver, "Claude Code: old plugin off", "Claude Code: old plugin on")}{yes(s.codex.handedOver, "Codex: old plugin off", "Codex: old plugin on")}</>}
            action={<>
              <Button variant="ghost" aria-label="Undo turning off the old plugins" disabled={busy !== null || (!s.claude.handedOver && !s.codex.handedOver)} onClick={() => undo("handOver")}>Undo</Button>
              <Button disabled={busy !== null} onClick={() => call("harness.handOver")}>Turn them off</Button>
            </>}
          />
          <p className="px-3 py-2 text-xs text-muted-foreground">Each undo puts back what its own step changed, using backups bb made{s.backups.length ? ` (${plural(s.backups.length, "backup")})` : ""}.</p>
        </Card>
      )}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </Section>
  );
}

/** Settings › Import: save chats from before memory was turned on. */
export function ImportPastChats() {
  const rpc = useMemoryRpc();
  const { busy, error, run } = useAction();
  const [plan, setPlan] = useState<RpcMethods["backfill.dryRun"][1] | null>(null);
  const progress = useRemote("backfill.progress", {}, { pollMs: 3000 });
  const p = progress.data;
  return (
    <Section title="Import past chats" hint="Save chats from before memory was turned on.">
      <Card className="space-y-2.5 p-3">
        {plan ? (
          <dl className="grid grid-cols-2 gap-x-4 gap-y-0.5 sm:grid-cols-5" aria-label="What an import would do">
            {([["Chats it will save", plan.threads], ["Messages it will save", plan.messages], ["Already saved, skipped", plan.skippedAlreadyInHoncho], ["Not seen yet, skipped for now", plan.notYetSeenByCapture ?? 0], ["Messages that include the assistant's thinking", plan.reasoningMessages]] as const).map(([k, v]) => (
              <div key={k}><dt className="text-xs text-muted-foreground">{k}</dt><dd className="text-sm leading-5 tabular-nums">{v.toLocaleString()}</dd></div>
            ))}
          </dl>
        ) : <p className="text-xs text-muted-foreground">Press "Check first" to see what an import would save. It only counts and changes nothing.</p>}
        {p && (p.running || p.total > 0) ? (
          <div className="space-y-1">
            <Progress value={p.done} max={p.total} label="Import progress" />
            <p className="text-xs text-muted-foreground">{p.running ? "Importing" : "Stopped"} · {p.done.toLocaleString()} of {p.total.toLocaleString()} messages</p>
          </div>
        ) : null}
        {p?.error ? <p className="text-xs text-destructive">{p.error}</p> : null}
        <div className="flex items-center gap-2">
          <Button disabled={busy !== null || p?.running === true} onClick={() => void run("dry", async () => setPlan(await rpc.call("backfill.dryRun", {})))}>Check first</Button>
          {p?.running ? (
            <Button variant="danger" disabled={busy !== null} onClick={() => void run("stop", async () => { await rpc.call("backfill.stop", {}); await progress.refetch(); })}>Stop</Button>
          ) : (
            <Button disabled={busy !== null || !plan || plan.messages === 0} onClick={() => void run("start", async () => { await rpc.call("backfill.start", {}); await progress.refetch(); })}>Import</Button>
          )}
          {plan && plan.messages === 0 ? <span className="text-xs text-muted-foreground">Nothing to import</span> : null}
          {error ? <span className="text-xs text-destructive">{error}</span> : null}
        </div>
      </Card>
    </Section>
  );
}

/** Transitional: page.tsx's old tab list still imports this. Remove once page.tsx shows SettingsTab. */
export const ConnectionTab = () => <SettingsTab section="server" />;
