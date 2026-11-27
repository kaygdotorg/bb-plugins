import { useState } from "react";
import type { ActivityEntry } from "../lib/contract";
import { clock, plainSummary, plural } from "./format";
import { useLabels, useRemote } from "./data";
import { ThreadLink } from "./links";
import { Badge, Button, Empty, Loading, Offline, StaleNote, cx, type Tone } from "./primitives";

const KIND_TONE: Record<ActivityEntry["kind"], Tone> = {
  upload: "good", recall: "neutral", tool: "neutral", delete: "warn", backfill: "neutral", harness: "neutral", failure: "bad",
};

const KIND_WORD: Record<ActivityEntry["kind"], string> = {
  upload: "Saved", recall: "Recalled", tool: "Agent tool", delete: "Deleted", backfill: "Past chats", harness: "Setup", failure: "Problem",
};

function Row({ entry, title }: { entry: ActivityEntry; title: string | null }) {
  const meta = [
    entry.messages !== undefined ? plural(entry.messages, "message") : null,
    entry.redactions ? `${entry.redactions} hidden` : null,
  ].filter(Boolean);
  return (
    <li className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-border px-3 py-1.5 last:border-b-0">
      <time className="w-16 shrink-0 text-xs tabular-nums text-muted-foreground" dateTime={new Date(entry.at).toISOString()}>{clock(entry.at)}</time>
      <span className="w-16 shrink-0"><Badge tone={KIND_TONE[entry.kind]}>{KIND_WORD[entry.kind]}</Badge></span>
      <span className="min-w-0 flex-[1_1_12rem]">
        <span className={cx("block truncate text-sm leading-5", entry.kind === "failure" && "text-destructive")} title={entry.error ?? plainSummary(entry.summary)}>{plainSummary(entry.summary)}</span>
        {entry.error ? <span className="block truncate text-xs text-muted-foreground">{entry.error}</span> : null}
      </span>
      {meta.length ? <span className="shrink-0 text-xs text-muted-foreground" title={entry.redactions ? "Hidden means private details (like keys) were replaced before saving" : undefined}>{meta.join(" · ")}</span> : null}
      {entry.reasoning ? <Badge title="The assistant's thinking was saved too">With thinking</Badge> : null}
      {entry.threadId ? <span className="flex max-w-40 shrink-0"><ThreadLink id={entry.threadId} title={title} /></span> : null}
    </li>
  );
}

/** How many entries Home shows before "Show all". */
export const RECENT_COUNT = 10;

/**
 * Home's "Recent activity": the newest RECENT_COUNT entries, and the full list in place after
 * "Show all" (or when the page opens on the old activity link).
 */
export function RecentActivity({ initiallyAll = false }: { initiallyAll?: boolean }) {
  const [all, setAll] = useState(initiallyAll);
  const [failuresOnly, setFailuresOnly] = useState(false);
  const feed = useRemote("activity.list", { limit: 100, ...(failuresOnly ? { kinds: ["failure" as const] } : {}) }, { onActivity: () => true });
  const entries = feed.data === null ? null : all ? feed.data : feed.data.slice(0, RECENT_COUNT);
  const labels = useLabels((entries ?? []).flatMap((e) => (e.threadId ? [e.threadId] : [])));
  const hidden = feed.data && !all ? feed.data.length - RECENT_COUNT : 0;
  return (
    <section className="space-y-2" aria-label="Recent activity">
      <header className="flex items-center gap-2">
        <h2 className="text-sm font-medium leading-5">Recent activity</h2>
        <span className="flex-1" />
        {all ? <Button variant={failuresOnly ? "outline" : "ghost"} aria-pressed={failuresOnly} onClick={() => setFailuresOnly(!failuresOnly)}>Show problems only</Button> : null}
        {hidden > 0 ? <Button variant="ghost" onClick={() => setAll(true)}>Show all</Button> : null}
        {all && !initiallyAll ? <Button variant="ghost" onClick={() => { setAll(false); setFailuresOnly(false); }}>Show less</Button> : null}
      </header>
      <StaleNote error={feed.data ? feed.error : null} />
      {entries === null ? (
        feed.error ? <Offline message={feed.error} onRetry={() => void feed.refetch()} /> : <Loading what="activity" />
      ) : entries.length === 0 ? (
        <Empty title={failuresOnly ? "No problems" : "Nothing yet"}>{failuresOnly ? "Saving and recall are working." : "This fills in once a chat is saved to memory."}</Empty>
      ) : (
        <ul className="overflow-hidden rounded-lg border border-border bg-card" aria-label="activity">
          {entries.map((entry) => <Row key={entry.id} entry={entry} title={entry.threadId ? labels.thread(entry.threadId) : null} />)}
        </ul>
      )}
    </section>
  );
}
