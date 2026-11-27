import { useAction, useMemoryRpc, useRemote } from "./data";
import { learningCount, type Learning } from "./status";
import { Button } from "./primitives";

export function learningLine(learning: Learning | null): string {
  const n = learningCount(learning);
  return n === null ? "Checking what's still learning…" : n > 0 ? `Still learning (${n.toLocaleString()})` : "Up to date";
}

export function lastRunLine(learning: Learning | null): string {
  if (!learning) return "";
  return learning.lastRun ? `Last consolidated ${new Date(learning.lastRun.at).toLocaleString()} · ${learning.lastRun.status}` : "Not consolidated yet";
}

/** "Still learning (N)" with "Consolidate now" and the last run. Data comes from the caller's status store. */
export function LearningRow({ learning, onChanged }: { learning: Learning | null; onChanged(): void }) {
  const rpc = useMemoryRpc();
  const action = useAction();
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <div className="min-w-0 flex-1">
        <p className="text-sm leading-5" title="Memory works through new messages in the background before they show up as memories.">{learningLine(learning)}</p>
        <p className="text-xs text-muted-foreground" title="Consolidating combines related memories into longer-term ones.">{lastRunLine(learning)}</p>
      </div>
      <Button disabled={!!action.busy || !learning} onClick={() => void action.run("consolidate", async () => { await rpc.call("learning.consolidate", {}); onChanged(); })}>
        {action.busy ? "Consolidating…" : "Consolidate now"}
      </Button>
      {action.error ? <p role="alert" className="w-full text-xs text-destructive">{action.error}</p> : null}
    </div>
  );
}

export function ChatSummary({ threadId }: { threadId: string }) {
  const s = useRemote("thread.summary", { threadId }, { live: false, onActivity: (a) => a.threadId === threadId && a.kind === "upload" });
  return <details className="text-xs"><summary className="cursor-pointer text-muted-foreground">This chat so far</summary><p className="mt-2 whitespace-pre-wrap break-words">{s.data?.content ?? (s.error ? "The chat summary is unavailable." : s.loading ? "Loading summary…" : "No summary yet. It appears after Honcho processes this chat.")}</p></details>;
}
