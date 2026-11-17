// Setting up and moving servers (Q66, Q67) in Settings › Server › Your server: "Set up a new server"
// (bootstrap, then the offer to use it), "Move to the standard layout" (migrate) on a server run by
// systemd services, "Undo the move" after one, and the backups list with Restore. Every change goes
// through the shared plan → confirm → live log dialog in ./server.
import { useState } from "react";
import type { ChangePlan, ChangeRun, ServerBackups, ServerProfile } from "../lib/server/types";
import { apiAddress, newServerFacts } from "../lib/server/adopt";
import { useAction, useMemoryRpc } from "./data";
import { useServerPlan } from "./server";
import { Button, Card, cx, inputClass } from "./primitives";

type Start = (kind: ChangePlan["kind"], input?: unknown, target?: string) => void;

function sizeWords(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });

/** After a set-up finished: offer to switch bb to the new server. The key is installed server-side. */
export function UseNewServer({ plan, run }: { plan: ChangePlan; run: ChangeRun }) {
  const rpc = useMemoryRpc();
  const { busy, error, run: act } = useAction();
  const [done, setDone] = useState<string | null>(null);
  const [later, setLater] = useState(false);
  const facts = newServerFacts(plan.facts);
  if (!facts || run.status !== "done") return null;
  let address: string | null = null;
  let unreachable: string | null = null;
  try { address = apiAddress(facts); } catch (e) { unreachable = e instanceof Error ? e.message : String(e); }

  if (done) return <p role="status" className="text-sm leading-5">bb now uses the new server at <span className="font-mono">{done}</span>.</p>;
  if (unreachable) return <p className="text-xs text-muted-foreground">{unreachable}</p>;
  if (later) return <p className="text-xs text-muted-foreground">bb keeps using your current server. To switch later, type <span className="font-mono">{address}</span> in Server address and add a key for it.</p>;
  return (
    <div className="space-y-2" aria-label="Use the new server">
      <p className="text-sm leading-5">The new server is ready at <span className="font-mono">{address}</span>. Use it now?</p>
      <p className="text-xs text-muted-foreground">
        bb then saves new memories in the workspace {facts.workspace} on the new server, which starts empty. What your current server holds stays there; bb doesn't copy it over. bb also looks after the new server from here, and signs in with a key it makes on the new server.
      </p>
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={busy !== null} onClick={() => void act("use", async () => { const r = await rpc.call("server.useNew", { planId: plan.id }); setDone(r.baseUrl); })}>{busy ? "Switching…" : "Use the new server"}</Button>
        <Button variant="ghost" disabled={busy !== null} onClick={() => setLater(true)}>Not now</Button>
      </div>
    </div>
  );
}

/** Shown when bb looks after no server yet: set one up on this computer or on a machine you name. */
export function SetUpServer({ onDone }: { onDone?(): void }) {
  const plans = useServerPlan(onDone, (plan, run) => <UseNewServer plan={plan} run={run} />);
  const [open, setOpen] = useState(false);
  const [where, setWhere] = useState<"local" | "remote">("local");
  const [login, setLogin] = useState("");
  const [address, setAddress] = useState("127.0.0.1");
  const [port, setPort] = useState("8000");
  const [user, setUser] = useState("");

  if (!open && !plans.open) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-xs text-muted-foreground">No Honcho server yet? bb can set one up with podman, on this computer or on a machine you can log in to.</p>
        <Button onClick={() => setOpen(true)}>Set up a new server</Button>
      </div>
    );
  }
  const target = where === "local" ? "local" : login.trim();
  const portNumber = Number(port);
  const ready = target !== "" && Number.isInteger(portNumber) && address.trim() !== "";
  const input: Record<string, unknown> = { bindAddress: address.trim(), apiPort: portNumber };
  if (user.trim()) input.user = user.trim();
  const id = (name: string) => `server-setup-${name}`;

  return (
    <section aria-label="Set up a new server" className="space-y-2">
      {!plans.open ? (
        <Card className="space-y-3 p-3">
          <h3 className="text-sm font-medium leading-5">Set up a new server</h3>
          <fieldset className="space-y-1">
            <legend className="text-xs text-muted-foreground">Where</legend>
            <label className="flex items-center gap-2 text-sm leading-5"><input type="radio" name="server-setup-where" checked={where === "local"} onChange={() => setWhere("local")} /> This computer</label>
            <label className="flex items-center gap-2 text-sm leading-5"><input type="radio" name="server-setup-where" checked={where === "remote"} onChange={() => setWhere("remote")} /> Another machine</label>
          </fieldset>
          {where === "remote" ? (
            <div className="space-y-1">
              <label htmlFor={id("login")} className="block text-xs text-muted-foreground">Login (SSH), like root@myserver</label>
              <input id={id("login")} className={cx(inputClass, "font-mono")} value={login} spellCheck={false} autoComplete="off" onChange={(e) => setLogin(e.target.value)} />
            </div>
          ) : null}
          <details className="space-y-2">
            <summary className="cursor-pointer text-xs text-muted-foreground">Options</summary>
            <div className="space-y-2 pt-2">
              <div className="space-y-1">
                <label htmlFor={id("address")} className="block text-xs text-muted-foreground">Listen address</label>
                <input id={id("address")} className={cx(inputClass, "font-mono")} value={address} spellCheck={false} autoComplete="off" onChange={(e) => setAddress(e.target.value)} />
                <p className="text-xs text-muted-foreground">127.0.0.1 answers only on that machine. On another machine, use an address this computer can reach.</p>
              </div>
              <div className="space-y-1">
                <label htmlFor={id("port")} className="block text-xs text-muted-foreground">Port</label>
                <input id={id("port")} className={cx(inputClass, "font-mono")} inputMode="numeric" value={port} autoComplete="off" onChange={(e) => setPort(e.target.value)} />
              </div>
              <div className="space-y-1">
                <label htmlFor={id("user")} className="block text-xs text-muted-foreground">Server user</label>
                <input id={id("user")} className={cx(inputClass, "font-mono")} value={user} placeholder="Picked for you" spellCheck={false} autoComplete="off" onChange={(e) => setUser(e.target.value)} />
                <p className="text-xs text-muted-foreground">The account the server runs as. Empty: your login, or a new user honcho when you log in as root (honcho-pod if honcho is already taken).</p>
              </div>
            </div>
          </details>
          <div className="flex flex-wrap items-center gap-2">
            <Button disabled={!ready || plans.busy !== null} onClick={() => plans.start("bootstrap", input, target)}>{plans.busy ? "Checking…" : "Show the plan"}</Button>
            <Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
          </div>
        </Card>
      ) : null}
      {plans.error ? <p role="alert" className="text-xs text-destructive">{plans.error}</p> : null}
      {plans.dialog}
    </section>
  );
}

/** On a server run by systemd services: offer the move to the standard layout (Q66: offered, never automatic). */
export function MoveToStandard({ profile, busy, start }: { profile: ServerProfile; busy: boolean; start: Start }) {
  return (
    <div className="flex flex-wrap items-start gap-2">
      <p className="min-w-0 flex-1 text-xs text-muted-foreground">
        bb can move {profile.hostname || "this server"} to its standard layout: podman containers under their own user, where updates are a quick swap. bb copies the database and settings over and checks that nothing is missing. The old services stay installed but turned off, and the old database isn't changed, so you can go back with Undo the move.
      </p>
      <Button variant="ghost" disabled={busy} onClick={() => start("migrate", {})}>Move to the standard layout</Button>
    </div>
  );
}

/** After a move: put the kept systemd services back. */
export function UndoMove({ busy, start }: { busy: boolean; start: Start }) {
  return (
    <div className="flex flex-wrap items-start gap-2">
      <p className="min-w-0 flex-1 text-xs text-muted-foreground">
        bb moved this server from systemd services, which are still installed. Undo the move turns them back on with the database they had before the move, then removes the podman services. bb saves the podman database first, so nothing saved since the move is lost.
      </p>
      <Button variant="ghost" disabled={busy} onClick={() => start("migrate-rollback", {})}>Undo the move</Button>
    </div>
  );
}

/** The server's saved database dumps, read when opened. Restore is a planned change with typed confirmation. */
export function Backups({ busy, start }: { busy: boolean; start: Start }) {
  const rpc = useMemoryRpc();
  const [list, setList] = useState<ServerBackups | null>(null);
  const load = useAction();
  const refresh = () => void load.run("backups", async () => { setList(await rpc.call("server.backups", {})); });
  return (
    <details className="space-y-2" onToggle={(e) => { if ((e.currentTarget as HTMLDetailsElement).open && !list) refresh(); }}>
      <summary className="cursor-pointer text-sm font-medium leading-5">Backups</summary>
      <div className="space-y-2 pt-2">
        {load.error ? <p role="alert" className="text-xs text-destructive">{load.error}</p> : null}
        {!list ? (load.busy ? <p className="text-xs text-muted-foreground">Loading backups…</p> : null) : !list.backups.length ? (
          <p className="text-xs text-muted-foreground">No backups yet{list.dir ? ` in ${list.dir}` : ""}. Back up now makes one.</p>
        ) : (
          <>
            <Card className="divide-y divide-border">
              {list.backups.map((b) => (
                <div key={b.name} className="flex flex-wrap items-center gap-2 px-3 py-2">
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm leading-5">{when(b.at)} · {sizeWords(b.bytes)}</span>
                    <span className="block font-mono text-xs text-muted-foreground">{b.name}</span>
                  </span>
                  {list.canRestore ? <Button variant="ghost" disabled={busy} onClick={() => start("restore", { backup: b.name })}>Restore</Button> : null}
                </div>
              ))}
            </Card>
            <p className="text-xs text-muted-foreground">
              {list.dir ? `On the server in ${list.dir}. ` : ""}{list.canRestore ? "Restoring replaces the database: bb saves the current one first." : "bb can't restore this kind of server by itself yet."}
            </p>
          </>
        )}
        {list ? <Button variant="ghost" disabled={load.busy !== null} onClick={refresh}>{load.busy ? "Loading…" : "Refresh"}</Button> : null}
      </div>
    </details>
  );
}
