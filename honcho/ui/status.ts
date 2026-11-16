// The plugin-wide memory status, as pure functions. Home, the sidebar badge and the title bar all
// derive from one Snapshot (see use-status.ts), so they never disagree.
import type { ExperimentalBadge } from "@get-bb/plugin-sdk/app";
import type { HarnessState, RpcMethods } from "../lib/contract";
import type { ServerView } from "../lib/server/types";
import { STALE_MS, plural } from "./format";

export type Health = RpcMethods["health"][1];
export type ConnectionTest = RpcMethods["connection.test"][1];
export type Learning = RpcMethods["learning.get"][1];
export type BackfillProgress = RpcMethods["backfill.progress"][1];

export interface Snapshot {
  health: Health | null;
  healthError: string | null;
  test: ConnectionTest | null;
  learning: Learning | null;
  /** The server bb looks after (server.get); absent or null while unknown or not managed. */
  server?: ServerView | null;
}

export const EMPTY_SNAPSHOT: Snapshot = { health: null, healthError: null, test: null, learning: null };

/** Sections of Settings a fix can open, as `settings/<section>` subPaths. */
export type SettingsSection = "server" | "assistants" | "privacy" | "import" | "advanced";

export type Fix =
  | { kind: "settings"; label: string; section: SettingsSection }
  | { kind: "thread"; label: string; threadId: string }
  | { kind: "flush"; label: string }
  | { kind: "connect"; label: string }
  | { kind: "handOver"; label: string }
  /** A server problem's fix: `restart:<role>`, `upgrade`, `backup`, `logs:<role>` or `settings` (ui/server.tsx fixAction). */
  | { kind: "server"; label: string; action: string };

export type ProblemId = "login" | "offline" | "tripwire" | "stuck" | `server:${string}`;
export interface Problem { id: ProblemId; tone: "critical" | "warning"; sentence: string; fix: Fix }

export type OverallState = "checking" | "unavailable" | "login" | "offline" | "saving";
export interface MemoryStatus {
  state: OverallState;
  /** Short, for the title bar and the top of Home: "Saving · 12 still learning". */
  line: string;
  /** Pending plus in-progress learning work, null while unknown. */
  learning: number | null;
  /** Most urgent first. */
  problems: Problem[];
}

/** The chat a tripwire message names ("... capturing thread <id>"), if any. */
export function tripwireThread(message: string | null | undefined): string | null {
  return message?.match(/thread (\S+)$/)?.[1] ?? null;
}

const loginRejected = (s: Snapshot) => s.health?.authFailing === true || s.test?.error === "key rejected";
const unreachable = (s: Snapshot) => s.test !== null && !s.test.ok && s.test.error !== "key rejected";

export function learningCount(learning: Learning | null): number | null {
  return learning ? learning.pending + learning.inProgress : null;
}

export function deriveProblems(s: Snapshot, now: number): Problem[] {
  const out: Problem[] = [];
  const login = loginRejected(s);
  const offline = !login && unreachable(s);
  if (login) out.push({ id: "login", tone: "critical", sentence: "Your memory server rejected the key, so new messages aren't being saved.", fix: { kind: "settings", label: "Check the key", section: "server" } });
  if (offline) out.push({ id: "offline", tone: "critical", sentence: "Can't reach your memory server. New messages wait here and are saved once it's back.", fix: { kind: "settings", label: "Check the server", section: "server" } });
  const h = s.health;
  if (h?.tripwire) {
    const threadId = tripwireThread(h.tripwire);
    out.push({
      id: "tripwire", tone: "critical",
      sentence: "The old Honcho plugin is still saving one chat. It stops by itself once that chat restarts.",
      fix: threadId ? { kind: "thread", label: "Open that chat", threadId } : { kind: "handOver", label: "Turn off the old plugins" },
    });
  }
  // A rejected key or an unreachable server already explains a stuck queue, and fixing it clears both.
  if (!login && !offline && h && h.oldestPendingAt !== null && now - h.oldestPendingAt > STALE_MS) {
    const n = Math.max(1, h.queued);
    out.push({ id: "stuck", tone: "warning", sentence: `${plural(n, "message")} ${n === 1 ? "has" : "have"} waited more than 10 minutes to be saved.`, fix: { kind: "flush", label: "Try again now" } });
  }
  // The server bb looks after (Q63): each problem with its one fix; without a fix, its logs or the setting.
  for (const p of s.server?.problems ?? []) {
    out.push({
      id: `server:${p.kind}:${p.role ?? ""}`, tone: p.tone ?? "warning", sentence: p.text,
      fix: p.fix ? { kind: "server", label: p.fix.label, action: p.fix.action } : { kind: "settings", label: "Open server settings", section: "server" },
    });
  }
  // Most urgent first, keeping each tone's order.
  return [...out.filter((p) => p.tone === "critical"), ...out.filter((p) => p.tone !== "critical")];
}

export function deriveStatus(s: Snapshot, now: number): MemoryStatus {
  const problems = deriveProblems(s, now);
  const learning = learningCount(s.learning);
  const learningPart = learning ? ` · ${learning.toLocaleString()} still learning` : "";
  if (problems.some((p) => p.id === "login")) return { state: "login", line: "Login rejected", learning, problems };
  if (problems.some((p) => p.id === "offline")) {
    const queued = s.health?.queued ?? 0;
    return { state: "offline", line: queued ? `Offline · ${queued.toLocaleString()} waiting` : "Offline", learning, problems };
  }
  if (!s.health) return { state: s.healthError ? "unavailable" : "checking", line: s.healthError ? "Status unavailable" : "Checking…", learning, problems };
  return { state: "saving", line: `Saving${learningPart}`, learning, problems };
}

/** A dot on the sidebar entry naming the most urgent problem; null when healthy. */
export function badgeFor(status: MemoryStatus): ExperimentalBadge | null {
  const top = status.problems[0];
  if (!top) return null;
  const more = status.problems.length - 1;
  return { tone: top.tone, label: `Memory: ${top.sentence}${more > 0 ? ` (and ${plural(more, "more problem")})` : ""}` };
}

// ---------- setup checklist (Q58, interim: only the steps that exist today) ----------

export type StepId = "server" | "assistants" | "handOver" | "import";
export interface SetupStep {
  id: StepId;
  title: string;
  /** null while unknown */
  done: boolean | null;
  optional: boolean;
  fix: Fix;
}

export function setupSteps(input: { test: ConnectionTest | null; harness: HarnessState | null; backfill: BackfillProgress | null }): SetupStep[] {
  const { test, harness, backfill } = input;
  return [
    { id: "server", title: "Memory server reachable", done: test ? test.ok : null, optional: false, fix: { kind: "settings", label: "Check the server", section: "server" } },
    { id: "assistants", title: "Claude Code and Codex use memory", done: harness ? harness.claude.hookInstalled && harness.codex.hookInstalled : null, optional: false, fix: { kind: "connect", label: "Turn on" } },
    { id: "handOver", title: "Old Honcho plugins stopped", done: harness ? harness.claude.handedOver && harness.codex.handedOver : null, optional: false, fix: { kind: "handOver", label: "Turn them off" } },
    { id: "import", title: "Import past chats (optional)", done: backfill ? backfill.total > 0 && !backfill.running && backfill.done >= backfill.total : null, optional: true, fix: { kind: "settings", label: "Import", section: "import" } },
  ];
}

/** The checklist shows while a required step is known to be not done, and hides once they all are. */
export function checklistVisible(steps: readonly SetupStep[]): boolean {
  return steps.some((s) => !s.optional && s.done === false);
}
