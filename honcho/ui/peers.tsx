import { useState } from "react";
import { ago } from "./format";
import { useAction, useMemoryRpc, useRemote } from "./data";
import { Button, Empty, Loading, Offline, Section, inputClass } from "./primitives";
import { SettingsTab } from "./settings";

function PeerRow({ providerId, peer, firstSeen, onChanged }: { providerId: string; peer: string; firstSeen: number | null; onChanged(): void }) {
  const rpc = useMemoryRpc();
  const { busy, error, run } = useAction();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(peer);
  const save = () => void run("rename", async () => {
    await rpc.call("peers.rename", { providerId, peer: value.trim() });
    setEditing(false);
    onChanged();
  });
  return (
    <li className="flex items-center gap-3 border-b border-border px-3 py-2 last:border-b-0">
      <span className="w-28 shrink-0 truncate text-sm leading-5">{providerId}</span>
      <span aria-hidden="true" className="text-xs text-muted-foreground">→</span>
      {editing ? (
        <form className="flex min-w-0 flex-1 items-center gap-2" onSubmit={(e) => { e.preventDefault(); save(); }}>
          <input aria-label={`Name for ${providerId}`} className={inputClass} value={value} onChange={(e) => setValue(e.target.value)} autoFocus />
          <Button type="submit" disabled={busy !== null || !value.trim() || value.trim() === peer}>Save</Button>
          <Button variant="ghost" onClick={() => { setEditing(false); setValue(peer); }}>Cancel</Button>
        </form>
      ) : (
        <>
          <span className="min-w-0 flex-1 truncate font-mono text-xs">{peer}</span>
          <span className="shrink-0 text-xs text-muted-foreground">{firstSeen ? `First used ${ago(firstSeen)}` : "Not used yet"}</span>
          <Button variant="ghost" className="h-6 px-1.5" onClick={() => setEditing(true)}>Rename</Button>
        </>
      )}
      {error ? <span className="text-xs text-destructive">{error}</span> : null}
    </li>
  );
}

/** The name each assistant is saved under. Part of Settings › Assistants. */
export function AssistantNames() {
  const peers = useRemote("peers.list", {});
  return (
    <Section title="Assistant names" hint="Each assistant (Claude Code, Codex and so on) is saved under its own name, so memory can tell who said what. A name can't be changed or deleted once it has been used, so renaming starts a new name from now on and the old one keeps what it already has.">
      {peers.data === null ? (
        peers.error ? <Offline message={peers.error} onRetry={() => void peers.refetch()} /> : <Loading what="assistants" />
      ) : peers.data.length === 0 ? (
        <Empty title="No assistants yet">An assistant shows up here the first time it is used.</Empty>
      ) : (
        <ul className="overflow-hidden rounded-lg border border-border bg-card" aria-label="Assistants">
          {peers.data.map((p) => <PeerRow key={p.providerId} {...p} onChanged={() => void peers.refetch()} />)}
        </ul>
      )}
    </Section>
  );
}

/** Transitional: page.tsx's old tab list still imports this. Remove once page.tsx shows SettingsTab. */
export const PeersTab = () => <SettingsTab section="assistants" />;
