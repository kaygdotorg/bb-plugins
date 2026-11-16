// Shared shapes for running the Honcho server (Q63-Q70). Every slice of lib/server/ uses these.

export type ServerLayout = "native-systemd" | "podman" | "none";

export interface ServiceState {
  /** A stable role, not the unit name: api, deriver, embeddings, mcp, database, cache. */
  role: "api" | "deriver" | "embeddings" | "mcp" | "database" | "cache" | "health" | "update" | "other";
  unit: string;
  active: "active" | "inactive" | "failed" | "activating" | "unknown";
  enabled: boolean | null;
  since: string | null;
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
}

export type ServerProblemKind = "service-down" | "failed-jobs" | "health-failing" | "updates-off" | "low-disk" | "unreachable";
export interface ServerProblem { kind: ServerProblemKind; text: string; fix: { label: string; action: string } | null }

/** A planned change (Q67): shown first, confirmed, then run with a live step log. */
export interface PlanStep { id: string; title: string; detail?: string }
export interface ChangePlan {
  id: string;
  kind: "upgrade" | "restart" | "backup" | "restore" | "models" | "rotate-keys" | "bootstrap" | "migrate";
  title: string;
  steps: PlanStep[];
  /** What is saved before the change, in plain words; null when nothing needs saving. */
  backup: string | null;
  rollback: string | null;
  /** Typed confirmation required (rotate-keys, migrate, restore): the user types this text. */
  confirmText: string | null;
  createdAt: string;
  expiresAt: string;
}
export interface StepLog { stepId: string; status: "pending" | "running" | "done" | "failed" | "skipped"; output: string }
export interface ChangeRun { planId: string; status: "running" | "done" | "failed" | "rolled-back"; steps: StepLog[]; startedAt: string; endedAt: string | null }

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
   * Hands a secret a step produced (e.g. the admin key bootstrap mints) to the
   * caller who confirmed the plan, once. The engine never logs, stores or
   * returns it in the ChangeRun. Absent when the engine can't hand one back;
   * a step that would mint a secret then fails before minting.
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
  /** Undoes completed steps after a failure, newest first. */
  rollback?(input: I, ctx: ChangeContext, completed: string[]): Promise<void>;
}
