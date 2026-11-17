// Shared shapes for running the Honcho server (Q63-Q70). Every slice of lib/server/ uses these.

export type ServerLayout = "native-systemd" | "podman" | "none";

export interface ServiceState {
  /** A stable role, not the unit name: api, deriver, embeddings, mcp, database, cache. */
  role: "api" | "deriver" | "embeddings" | "mcp" | "database" | "cache" | "health" | "update" | "other";
  unit: string;
  active: "active" | "inactive" | "failed" | "activating" | "unknown";
  enabled: boolean | null;
  since: string | null;
  /** systemd scope of the unit: system, or the login's user manager (rootless podman). null: not a systemd unit. */
  scope?: "system" | "user" | null;
}

export interface ServerProfile {
  target: string;
  layout: ServerLayout;
  hostname: string;
  honchoVersion: string | null;
  /** Where the env file lives on the server. Its values never leave the server. */
  envFile: string | null;
  /** Env variable names that are set (non-empty). */
  envSet: string[];
  services: ServiceState[];
  /** native-systemd only: the server's own update command, if any, and whether its unit is enabled. */
  updater: { command: string; enabled: boolean } | null;
  diskFreeBytes: number | null;
  probedAt: string;
  /** Size of the disk diskFreeBytes is measured on, for the percentage rule. */
  diskTotalBytes?: number | null;
  /** The app or data directory the disk numbers are for. */
  diskPath?: string | null;
  /** The login the probe ran as on the server. */
  user?: string | null;
  /** The port the API listens on, on the server's loopback. */
  apiPort?: number | null;
  /** GET /health on the server's own API port answered 200. null when it wasn't tried. */
  apiHealthy?: boolean | null;
  /** The processing queue, where the server shows it without a key. null: the plugin's learning.get covers it. */
  queue?: ServerQueue | null;
  /** The server's own health check result (hd02: /var/lib/honcho/health/memory.json). */
  healthCheck?: { ok: boolean; checkedAt: string | null; warnings: string[] } | null;
  /** podman only: whose containers they are and their name prefix (root also looks at other users'). */
  podman?: PodmanOwner | null;
  /** The default podman users (honcho, honcho-pod) on the server: whether each exists, and whether bb set it up. */
  accounts?: ServerAccount[];
}

export interface PodmanOwner {
  user: string;
  prefix: string;
  /** A move from systemd services left the old services installed (and their state recorded), so it can be undone. */
  nativeKept: boolean;
}
export interface ServerAccount { name: string; exists: boolean; ours: boolean }

export interface ServerQueue {
  pending: number | null;
  /** Jobs that failed since the server's cut-over (hd02's health check counts these). */
  failed: number | null;
  /** Failed jobs from before the cut-over, kept for review; not a current problem. */
  historicalFailed: number | null;
  source: "health-check" | "database" | "api";
}

export type ServerProblemKind = "service-down" | "failed-jobs" | "health-failing" | "updates-off" | "low-disk" | "unreachable" | "update-failed";
/**
 * `fix.action` is one of: `restart:<role>` or `restart:all`, `upgrade`, `backup`, `logs:<role>`, `settings`.
 * `tone` (critical | warning) orders Home's list; a missing tone reads as warning.
 */
export interface ServerProblem { kind: ServerProblemKind; text: string; fix: { label: string; action: string } | null; tone?: "critical" | "warning"; role?: ServiceState["role"] }

/** A planned change (Q67): shown first, confirmed, then run with a live step log. */
export interface PlanStep { id: string; title: string; detail?: string }
export interface ChangePlan {
  id: string;
  kind: "upgrade" | "restart" | "backup" | "restore" | "models" | "rotate-keys" | "bootstrap" | "migrate" | "migrate-rollback";
  title: string;
  steps: PlanStep[];
  /** What is saved before the change, in plain words; null when nothing needs saving. */
  backup: string | null;
  rollback: string | null;
  /** Typed confirmation required (rotate-keys, migrate, restore): the user types this text. */
  confirmText: string | null;
  /** Non-secret facts about the change for the page (bootstrap: where the new server listens). */
  facts?: Record<string, string | number>;
  createdAt: string;
  expiresAt: string;
}
export interface StepLog { stepId: string; status: "pending" | "running" | "done" | "failed" | "skipped"; output: string }
export interface ChangeRun {
  planId: string; status: "running" | "done" | "failed" | "rolled-back"; steps: StepLog[]; startedAt: string; endedAt: string | null;
  /** The plan's kind and title, so a run from the history reads on its own. */
  kind?: ChangePlan["kind"]; title?: string;
  /** Plain-words reason when it failed. */
  error?: string | null;
}

/**
 * One kind of planned change. The change engine (lib/server/changes.ts, ops slice)
 * stores plans, checks the typed confirmation, runs the steps in order with a live
 * log, and calls rollback when a step fails. Each slice exports its handlers;
 * server wiring registers them all.
 */
export interface ChangeContext {
  runner: import("./ssh.js").Runner;
  target: string;
  profile: ServerProfile;
  /** Appends redacted progress text to the step's log. */
  log(text: string): void;
  signal: AbortSignal;
  /** Reads a bb secret the user entered through bb's secrets prompt (e.g. a provider key). Never logged. */
  secret(name: string): Promise<string | null>;
  /**
   * Hands a secret the change produced (e.g. a newly minted key) to the user once, outside the
   * log, the plan, RPC results and activity. Optional: without it the value is only installed.
   */
  secretOutput?(name: string, value: string): void;
}
export interface ChangeHandler<I = unknown> {
  kind: ChangePlan["kind"];
  /** Validates the page's input (zod). Inputs never contain secret values. */
  parse(input: unknown): I;
  /** Pure: builds the plan the user sees. Throws a plain-words Error when the change can't apply to this server. */
  plan(input: I, profile: ServerProfile): Omit<ChangePlan, "id" | "createdAt" | "expiresAt">;
  /** Runs one step; throws to fail it. */
  run(stepId: string, input: I, ctx: ChangeContext): Promise<void>;
  /** Undoes completed steps after a failure. `completed` lists the done steps newest first. */
  rollback?(input: I, ctx: ChangeContext, completed: string[]): Promise<void>;
}

/** server.get: the managed server, its problems, and the change running on it. */
export interface ServerView {
  /** The `serverSsh` setting; "" when no server is managed. */
  target: string;
  profile: ServerProfile | null;
  problems: ServerProblem[];
  error: string | null;
  /** The change running on this server now, if any. */
  running: ChangeRun | null;
}

/** server.backups: the server's saved database dumps, newest first. Read-only. */
export interface ServerBackups {
  layout: ServerLayout;
  /** Where they are on the server. */
  dir: string | null;
  backups: Array<{ name: string; bytes: number; at: string }>;
  /** A restore change exists for this layout. */
  canRestore: boolean;
}

/** server.useNew: the settings a finished set-up switched bb to. Never the key. */
export interface UseNewResult { ok: true; baseUrl: string; workspace: string; target: string }

/** server.logs: one service's journal tail, already redacted. */
export interface ServerLogs { role: ServiceState["role"]; unit: string; text: string; lines: number; redactions: number }
