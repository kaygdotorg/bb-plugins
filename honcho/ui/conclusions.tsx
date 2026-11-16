import { useCallback, useState } from "react";
import type { ConclusionView } from "../lib/contract";
import { ORIGIN_WORDS, ago, originOf, plural, splitMatches } from "./format";
import { useAction, useMemoryRpc, useRemote } from "./data";
import { Badge, Button, Empty, Loading, Offline, StaleNote, inputClass } from "./primitives";
import { FixMemory, type FixOutcome } from "./wrong";

function Item({ c, onChanged, onFix }: { c: ConclusionView; onChanged(): void; onFix(c: ConclusionView, outcome: FixOutcome): void }) {
  const rpc = useMemoryRpc();
  const { busy, error, run } = useAction();
  const [fixing, setFixing] = useState(false);
  const origin = originOf(c);
  const fix = useCallback((outcome: FixOutcome) => { setFixing(outcome === "queued"); onFix(c, outcome); }, [c, onFix]);
  return (
    <li className="space-y-1 border-b border-border px-3 py-2 last:border-b-0">
      <p className={`text-sm leading-5 ${fixing ? "text-muted-foreground line-through" : ""}`}>{c.content}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={origin === "confirmed" ? "good" : origin === "agent" ? "warn" : "neutral"} title={ORIGIN_WORDS[origin].hint}>{ORIGIN_WORDS[origin].label}</Badge>
        <span className="text-xs text-muted-foreground">{ago(Date.parse(c.created_at))}</span>
        <span className="flex-1" />
        {error ? <span className="text-xs text-destructive">{error}</span> : null}
        {origin !== "confirmed" && !fixing ? (
          <Button variant="ghost" className="h-6 px-1.5" title="Say this is right, so memory trusts it more" disabled={busy !== null} onClick={() => void run("confirm", async () => { await rpc.call("conclusions.confirm", { id: c.id }); onChanged(); })}>That's right</Button>
        ) : null}
        <FixMemory id={c.id} content={c.content} onChange={fix} />
      </div>
    </li>
  );
}

/** How many things came back, in words. Never claims more than matched. */
export function resultsHeader(total: number, exact: number, query: string): string {
  if (!query) return `${total >= LIST_LIMIT ? `The newest ${total}` : capital(plural(total, "thing"))} memory has learned`;
  if (exact === 0) return `Nothing says "${query}" exactly. ${capital(plural(total, "related thing"))}`;
  const related = total - exact;
  return `${plural(exact, "thing")} match${exact === 1 ? "es" : ""} "${query}"${related > 0 ? `, plus ${related} related` : ""}`;
}

const LIST_LIMIT = 50;
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function ConclusionsTab() {
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const list = useRemote("conclusions.list", { ...(query ? { query } : {}), limit: LIST_LIMIT });
  // Rows counting down to removal: the server already hides them, so they are held in place here
  // (at the position they had) until the countdown ends or they are undone.
  const [held, setHeld] = useState<Map<string, { c: ConclusionView; index: number }>>(new Map());
  const { exact, related } = splitMatches(list.data ?? [], query);
  const ordered = [...exact, ...related];
  for (const [id, h] of [...held].sort((a, b) => a[1].index - b[1].index)) {
    if (!ordered.some((c) => c.id === id)) ordered.splice(Math.min(h.index, ordered.length), 0, h.c);
  }
  const refetch = list.refetch;
  const shown = ordered.map((c) => c.id);
  const onFix = useCallback((c: ConclusionView, outcome: FixOutcome) => {
    const drop = () => setHeld((old) => { const next = new Map(old); next.delete(c.id); return next; });
    if (outcome === "queued") setHeld((old) => new Map(old).set(c.id, { c, index: Math.max(0, shown.indexOf(c.id)) }));
    // Undone: keep holding the row until the list has it back, so it doesn't blink out.
    if (outcome === "undone") { void refetch().finally(drop); return; }
    if (outcome === "gone") drop();
    void refetch();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown.join("\n"), refetch]);
  const clear = () => { setDraft(""); setQuery(""); };
  return (
    <div className="space-y-2">
      <form className="flex flex-wrap gap-2" role="search" onSubmit={(e) => { e.preventDefault(); setQuery(draft.trim()); }}>
        <input
          aria-label="Search what memory has learned"
          className={`${inputClass} min-w-0 flex-1`}
          placeholder="Search what memory has learned"
          value={draft}
          // A new search replaces the old text: focusing selects it all, so typing never appends.
          onFocus={(e) => e.currentTarget.select()}
          onKeyDown={(e) => { if (e.key === "Escape") clear(); }}
          onChange={(e) => setDraft(e.target.value)}
        />
        <Button type="submit">Search</Button>
        {draft || query ? <Button variant="ghost" aria-label="Clear the search" onClick={clear}>Clear</Button> : null}
      </form>
      <StaleNote error={list.data ? list.error : null} />
      {list.data === null ? (
        list.error ? <Offline message={list.error} onRetry={() => void list.refetch()} /> : <Loading what="what memory has learned" />
      ) : ordered.length === 0 ? (
        <Empty title={query ? "No matches" : "Nothing learned yet"}>{query ? "Try a different phrase." : "Memory learns from your chats as they are saved."}</Empty>
      ) : (
        <>
          <p className="text-xs text-muted-foreground">{resultsHeader(ordered.length, exact.length, query)}. "That's right" makes memory trust it more. "Wrong?" lets you correct or remove it, with 10 seconds to undo.</p>
          <ul className="overflow-hidden rounded-lg border border-border bg-card" aria-label="Things memory has learned">
            {ordered.map((c) => <Item key={c.id} c={c} onChanged={() => void list.refetch()} onFix={onFix} />)}
          </ul>
        </>
      )}
    </div>
  );
}
