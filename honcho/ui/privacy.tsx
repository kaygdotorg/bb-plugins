import { useEffect, useRef, useState } from "react";
import type { PauseEntry, PrivacySettings } from "../lib/contract";
import { useAction, useLabels, useMemoryRpc, useRemote } from "./data";
import { ago, GROUP_HINT, lineErrors, type LineError } from "./format";
import { ThreadLink } from "./links";
import { Button, Card, Empty, Loading, Offline, Section, Switch, inputClass } from "./primitives";
import { SettingsTab } from "./settings";

const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);

const PAUSE_KIND = { thread: "Chat", project: "Project", group: "Group" } as const;

/** Everything paused (chats, projects and groups), each with its own resume. */
function Pauses() {
  const rpc = useMemoryRpc();
  const pauses = useRemote("pause.list", {});
  const labels = useLabels(
    (pauses.data ?? []).filter((p) => p.kind === "thread").map((p) => p.id),
    (pauses.data ?? []).filter((p) => p.kind === "project").map((p) => p.id),
  );
  const { busy, error, run } = useAction();
  const resume = (p: PauseEntry) => void run(`${p.kind}:${p.id}`, async () => {
    if (p.kind === "group") await rpc.call("groups.pause", { group: p.id, paused: false });
    else await rpc.call("pause.set", { kind: p.kind, id: p.id, paused: false });
    await pauses.refetch();
  });
  return (
    <Section title="Paused" hint="Memory doesn't save paused chats, projects or groups. Whatever was saved earlier stays.">
      {pauses.data === null ? (
        pauses.error ? <Offline message={pauses.error} onRetry={() => void pauses.refetch()} /> : <Loading what="paused chats" />
      ) : pauses.data.length === 0 ? (
        <Empty title="Nothing is paused" />
      ) : (
        <ul className="overflow-hidden rounded-lg border border-border bg-card" aria-label="Paused chats, projects and groups">
          {pauses.data.map((p) => (
            <li key={`${p.kind}:${p.id}`} className="flex items-center gap-3 border-b border-border px-3 py-1.5 last:border-b-0">
              <span className="w-14 shrink-0 text-xs text-muted-foreground">{PAUSE_KIND[p.kind]}</span>
              {p.kind === "thread" ? (
                <span className="flex min-w-0 flex-1"><ThreadLink id={p.id} title={labels.thread(p.id)} /></span>
              ) : (
                <span className="min-w-0 flex-1 truncate text-sm leading-5" title={p.kind === "group" ? GROUP_HINT : undefined}>{p.kind === "project" ? labels.project(p.id) ?? "Unnamed project" : p.id}</span>
              )}
              <span className="shrink-0 text-xs text-muted-foreground">Paused {ago(p.since)}</span>
              <Button variant="ghost" className="h-6 px-1.5" title="Start saving again" aria-label={`Resume ${PAUSE_KIND[p.kind].toLowerCase()} ${p.kind === "group" ? p.id : ""}`.trim()} disabled={busy !== null} onClick={() => resume(p)}>Resume</Button>
            </li>
          ))}
        </ul>
      )}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </Section>
  );
}

type Field = "denyRemotes" | "denyPaths" | "patterns";
const FIELDS: Field[] = ["denyRemotes", "denyPaths", "patterns"];
const asText = (settings: PrivacySettings): Record<Field, string> => ({ denyRemotes: settings.denyRemotes.join("\n"), denyPaths: settings.denyPaths.join("\n"), patterns: settings.patterns.join("\n") });
const normal = (text: string) => JSON.stringify(lines(text));

/** Problems the server reported for one box, each beside the line it is about. */
function LineProblems({ text, errors }: { text: string; errors: LineError[] }) {
  if (errors.length === 0) return null;
  const entries = lines(text);
  // The server counts entries (blank lines dropped); the person counts lines in the box.
  const rawLines = text.split("\n").flatMap((l, i) => (l.trim() ? [i + 1] : []));
  return (
    <ul className="space-y-0.5" aria-label="Problems">
      {errors.map((e) => (
        <li key={`${e.index ?? "all"}:${e.message}`} role="alert" className="flex gap-2 text-xs text-destructive">
          {e.index === null ? null : <span className="shrink-0 font-mono">Line {rawLines[e.index] ?? e.index + 1}</span>}
          <span className="min-w-0 flex-1 break-words">{e.index === null ? null : <span className="font-mono">{entries[e.index] ?? ""} </span>}{e.message}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * The three rule boxes. The text lives in the textareas themselves (uncontrolled), so typing
 * never re-renders anything or calls the server; the only state is whether it differs from what
 * is saved, and it changes only when that flips. Save is the one call.
 */
function Rules({ settings, onSaved }: { settings: PrivacySettings; onSaved(): void }) {
  const rpc = useMemoryRpc();
  const { busy, error, run } = useAction();
  const boxes = useRef<Record<Field, HTMLTextAreaElement | null>>({ denyRemotes: null, denyPaths: null, patterns: null });
  const saved = useRef(asText(settings));
  const [dirty, setDirty] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [problems, setProblems] = useState<LineError[]>([]);
  const [snapshot, setSnapshot] = useState(() => asText(settings)); // the text the problems refer to

  const read = (): Record<Field, string> => ({ denyRemotes: boxes.current.denyRemotes?.value ?? "", denyPaths: boxes.current.denyPaths?.value ?? "", patterns: boxes.current.patterns?.value ?? "" });
  const recompute = () => {
    const now = read();
    setDirty(FIELDS.some((f) => normal(now[f]) !== normal(saved.current[f])));
  };
  const write = (text: Record<Field, string>, only?: (f: Field) => boolean) => {
    for (const f of FIELDS) if (boxes.current[f] && (!only || only(f))) boxes.current[f]!.value = text[f];
  };

  // The stored value changed (our own save, or someone else's). Fields the user hasn't touched
  // follow it; a field with unsaved typing keeps the typing.
  const storedKey = JSON.stringify(asText(settings));
  useEffect(() => {
    const next = asText(settings);
    const before = saved.current;
    saved.current = next;
    write(next, (f) => normal(boxes.current[f]?.value ?? "") === normal(before[f]));
    recompute();
  }, [storedKey]);

  const box = (field: Field, label: string, hint: string, placeholder: string) => (
    <label className="block space-y-1">
      <span className="text-xs">{label}</span>
      <span className="block text-xs text-muted-foreground">{hint}</span>
      <textarea
        aria-label={label}
        aria-invalid={problems.some((p) => p.field === field)}
        ref={(el) => { boxes.current[field] = el; }}
        className={`${inputClass} min-h-16 font-mono`}
        defaultValue={saved.current[field]}
        placeholder={placeholder}
        spellCheck={false}
        onChange={() => {
          setJustSaved(false);
          setProblems((old) => (old.some((p) => p.field === field) ? old.filter((p) => p.field !== field) : old));
          recompute();
        }}
      />
      <LineProblems text={snapshot[field]} errors={problems.filter((p) => p.field === field)} />
    </label>
  );

  const save = () => void run("save", async () => {
    const now = read();
    setSnapshot(now);
    setProblems([]);
    try {
      const result = await rpc.call("privacy.set", { denyRemotes: lines(now.denyRemotes), denyPaths: lines(now.denyPaths), patterns: lines(now.patterns) });
      // The server may tidy the lists (duplicates, spaces). What it returns is what is now saved.
      const stored = result && Array.isArray((result as PrivacySettings).patterns) ? asText(result as PrivacySettings) : now;
      saved.current = { ...saved.current, ...stored };
      // Only fields the user hasn't changed since pressing save take the tidied text.
      write(stored, (f) => normal(boxes.current[f]?.value ?? "") === normal(now[f]));
      recompute();
      setJustSaved(true);
      onSaved();
    } catch (e) {
      const found = lineErrors(e);
      setProblems(found);
      if (found.length === 0) throw e; // no line to blame: shows as the general message. the text stays.
      throw new Error(found.length === 1 ? "One entry needs fixing" : `${found.length} entries need fixing`);
    }
  });

  return (
    <Section title="Never save or hide" hint="One entry per line.">
      <Card className="space-y-3 p-3">
        {box("denyRemotes", "Skip these repositories", "Chats in a repository with a matching address (the one you clone from) are never saved. For example git@github.com:client/*", "git@github.com:client/*")}
        {box("denyPaths", "Skip these folders", "Chats in these folders are never saved. /work/client/** covers everything inside; a single * stays within one folder.", "/work/client/**")}
        {box("patterns", "Hide text matching", "Text that matches one of these patterns is replaced with [REDACTED] before anything is saved. These are patterns (advanced), so leave this empty unless you know how they work. One per line.", "")}
        <div className="flex items-center gap-2">
          <Button disabled={!dirty || busy !== null} onClick={save}>Save</Button>
          {error ? <span role="alert" className="text-xs text-destructive">{error}</span>
            : dirty ? <span className="text-xs text-muted-foreground">Unsaved changes</span>
            : justSaved ? <span role="status" className="text-xs text-muted-foreground">Saved</span> : null}
        </div>
      </Card>
    </Section>
  );
}

/** Runs only when the button is pressed; typing here is local. */
function TestBox() {
  const rpc = useMemoryRpc();
  const { busy, error, run } = useAction();
  const box = useRef<HTMLTextAreaElement | null>(null);
  const [hasText, setHasText] = useState(false);
  const [result, setResult] = useState<{ text: string; count: number } | null>(null);
  return (
    <Section title="Try it on some text" hint="Paste text to see what would be hidden before saving. Nothing is saved.">
      <Card className="space-y-2 p-3">
        <textarea
          ref={box}
          aria-label="Text to try"
          className={`${inputClass} min-h-16 font-mono`}
          placeholder="Paste something that might hold a password or key"
          spellCheck={false}
          onChange={(e) => { setHasText(e.target.value.length > 0); setResult((old) => (old === null ? old : null)); }}
        />
        <div className="flex items-center gap-2">
          <Button disabled={busy !== null || !hasText} onClick={() => void run("test", async () => setResult(await rpc.call("privacy.test", { text: box.current?.value ?? "" })))}>Try it</Button>
          {result ? <span role="status" className="text-xs text-muted-foreground">{result.count === 0 ? "Nothing would be hidden" : `${result.count} would be hidden`}</span> : null}
          {error ? <span className="text-xs text-destructive">{error}</span> : null}
        </div>
        {result ? <pre aria-label="Text after hiding" className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-muted px-2 py-1.5 font-mono text-xs">{result.text}</pre> : null}
      </Card>
    </Section>
  );
}

function Deletes({ settings, onSaved }: { settings: PrivacySettings; onSaved(): void }) {
  const rpc = useMemoryRpc();
  const { busy, error, run } = useAction();
  const set = (patch: Partial<PrivacySettings>) => void run("toggle", async () => { await rpc.call("privacy.set", patch); onSaved(); });
  return (
    <Section title="When you delete a chat" hint="Archiving a chat keeps everything.">
      <Card className="space-y-3 p-3">
        <Switch label="Also delete its saved copy from memory" description="Removes the saved conversation. The short profile memory keeps about you may still mention it until that profile refreshes." checked={settings.deleteOnDelete} disabled={busy !== null} onChange={(v) => set({ deleteOnDelete: v })} />
        <Switch label="Also remove what memory learned from it" description="Removes what memory learned from the deleted messages." checked={settings.purgeConclusionsOnDelete} disabled={busy !== null} onChange={(v) => set({ purgeConclusionsOnDelete: v })} />
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
      </Card>
    </Section>
  );
}

/** Settings › Privacy: what's paused, what's never saved or hidden, and what deleting a chat removes. */
export function PrivacySection() {
  const settings = useRemote("privacy.get", {});
  return (
    <div className="space-y-5">
      <Pauses />
      {settings.data === null ? (
        settings.error ? <Offline message={settings.error} onRetry={() => void settings.refetch()} /> : <Loading what="privacy settings" />
      ) : (
        <>
          <Rules settings={settings.data} onSaved={() => void settings.refetch()} />
          <TestBox />
          <Deletes settings={settings.data} onSaved={() => void settings.refetch()} />
        </>
      )}
    </div>
  );
}

/** Transitional: page.tsx's old tab list still imports this. Remove once page.tsx shows SettingsTab. */
export const PrivacyTab = () => <SettingsTab section="privacy" />;
