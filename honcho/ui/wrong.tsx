import { useEffect, useState } from "react";
import type { RemovalTicket } from "../lib/contract";
import { useMemoryRpc } from "./data";
import { Button, inputClass } from "./primitives";

/** Seconds left until `dueAt`, re-rendering a few times a second; 0 once it passed. */
export function useCountdown(dueAt: number | null): number {
  const [, tick] = useState(0);
  useEffect(() => {
    if (dueAt === null) return;
    const timer = window.setInterval(() => {
      tick((n) => n + 1);
      if (Date.now() >= dueAt) window.clearInterval(timer);
    }, 250);
    return () => window.clearInterval(timer);
  }, [dueAt]);
  return dueAt === null ? 0 : Math.max(0, Math.ceil((dueAt - Date.now()) / 1000));
}

type Step =
  | { kind: "idle" }
  | { kind: "menu" }
  | { kind: "editing"; text: string }
  | { kind: "queued"; what: "Removed" | "Updated"; ticket: RemovalTicket }
  | { kind: "gone"; what: "Removed" | "Updated" };

export type FixOutcome = "queued" | "undone" | "gone";

/**
 * Q59: a quiet "Wrong?" on a memory. It opens Edit (inline field, Save/Cancel) and Remove; either one
 * shows "Removed · Undo" (or "Updated · Undo") counting down the 10 s before the old memory leaves bb.
 * `onChange` reports each step, so a list can hold the row in place while it counts down.
 */
export function FixMemory({ id, content, onChange }: { id: string; content: string; onChange?(outcome: FixOutcome): void }) {
  const rpc = useMemoryRpc();
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const secs = useCountdown(step.kind === "queued" ? step.ticket.dueAt : null);

  useEffect(() => {
    if (step.kind === "queued" && secs <= 0) { setStep({ kind: "gone", what: step.what }); onChange?.("gone"); }
  }, [step, secs, onChange]);

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : "That didn't work"); }
    finally { setBusy(false); }
  };
  const remove = () => act(async () => {
    const ticket = await rpc.call("conclusions.remove", { ids: [id] });
    setStep({ kind: "queued", what: "Removed", ticket });
    onChange?.("queued");
  });
  const save = (text: string) => act(async () => {
    const ticket = await rpc.call("conclusions.edit", { id, content: text.trim() });
    setStep({ kind: "queued", what: "Updated", ticket });
    onChange?.("queued");
  });
  const undo = (ticket: RemovalTicket) => act(async () => {
    await rpc.call("conclusions.undo", { undoToken: ticket.undoToken });
    setStep({ kind: "idle" });
    onChange?.("undone");
  });

  const err = error ? <span role="alert" className="text-xs text-destructive">{error}</span> : null;
  const small = "h-6 px-1.5";

  if (step.kind === "gone") return <p className="text-xs text-muted-foreground">{step.what}</p>;
  if (step.kind === "queued") {
    return (
      <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground" aria-live="polite">
        <span>{step.what}</span>
        <span aria-hidden="true">·</span>
        <Button variant="ghost" className={small} disabled={busy} onClick={() => void undo(step.ticket)}>Undo</Button>
        <span title="Until it leaves memory for good">{secs}s</span>
        {err}
      </p>
    );
  }
  if (step.kind === "editing") {
    const text = step.text;
    return (
      <form className="flex w-full flex-wrap items-center gap-1.5" onSubmit={(e) => { e.preventDefault(); if (text.trim()) void save(text); }}>
        <input
          aria-label="Corrected memory"
          className={`${inputClass} min-w-0 flex-1`}
          value={text}
          autoFocus
          maxLength={2_000}
          onKeyDown={(e) => { if (e.key === "Escape") setStep({ kind: "idle" }); }}
          onChange={(e) => setStep({ kind: "editing", text: e.target.value })}
        />
        <Button type="submit" className={small} disabled={busy || !text.trim() || text.trim() === content.trim()}>Save</Button>
        <Button variant="ghost" className={small} disabled={busy} onClick={() => setStep({ kind: "idle" })}>Cancel</Button>
        {err}
      </form>
    );
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <Button
        variant="ghost"
        className={small}
        aria-expanded={step.kind === "menu"}
        title="Correct or remove this memory"
        onClick={() => setStep(step.kind === "menu" ? { kind: "idle" } : { kind: "menu" })}
      >
        Wrong?
      </Button>
      {step.kind === "menu" ? (
        <>
          <Button variant="ghost" className={small} disabled={busy} onClick={() => setStep({ kind: "editing", text: content })}>Edit</Button>
          <Button variant="ghost" className={small} disabled={busy} onClick={() => void remove()}>Remove</Button>
        </>
      ) : null}
      {err}
    </span>
  );
}
