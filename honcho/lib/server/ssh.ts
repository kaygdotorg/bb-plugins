// Runs the plugin's own fixed scripts on the Honcho server (Q64).
// Scripts go over stdin to `bash -s`, so nothing is installed on the server and
// no argument is ever spliced into a shell string: arguments are validated and
// passed as positional parameters ($1, $2, ...).
import { spawn } from "node:child_process";

/** `local` runs on bb's own machine; anything else is an ssh destination like `root@hd02`. */
export type ServerTarget = "local" | string;

export interface RunResult { code: number; stdout: string; stderr: string; timedOut: boolean }
export interface RunOptions {
  /** Positional arguments for the script. Each must pass SAFE_ARG. */
  args?: string[];
  /** Data appended after the script, read by the script with `read`/`cat` (e.g. a secret value). Never logged. */
  input?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** `user@host`, `host`, or `user@host:port`-less ssh config aliases. No options, no spaces. */
const TARGET = /^(?:[a-z_][a-z0-9_.-]{0,31}@)?[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
/** Arguments are plain tokens: letters, digits and . _ - : / @ = + , */
export const SAFE_ARG = /^[A-Za-z0-9._:/@=+,-]{0,512}$/;

export class ServerScriptError extends Error {
  constructor(message: string, readonly result?: RunResult) { super(message); this.name = "ServerScriptError"; }
}

export function validTarget(target: string): boolean { return target === "local" || TARGET.test(target); }

export type Runner = (target: ServerTarget, script: string, options?: RunOptions) => Promise<RunResult>;

/** The real runner. Tests inject a fake `Runner` instead. */
export const runScript: Runner = (target, script, options = {}) => {
  if (!validTarget(target)) return Promise.reject(new ServerScriptError(`Not a valid server: ${target}`));
  const args = options.args ?? [];
  for (const arg of args) if (!SAFE_ARG.test(arg)) return Promise.reject(new ServerScriptError("A script argument has characters that aren't allowed."));
  // `--` ends bash's options; the first positional after `-s` is $1.
  const bashArgs = ["-s", "--", ...args];
  const [cmd, argv] = target === "local"
    ? ["bash", bashArgs]
    : ["ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-T", target, "bash", ...bashArgs.map(shellQuote)]];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv as string[], { stdio: ["pipe", "pipe", "pipe"], signal: options.signal });
    let stdout = ""; let stderr = ""; let timedOut = false;
    const cap = 4 * 1024 * 1024;
    child.stdout.on("data", (d) => { if (stdout.length < cap) stdout += d; });
    child.stderr.on("data", (d) => { if (stderr.length < cap) stderr += d; });
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, options.timeoutMs ?? 60_000);
    child.on("error", (error) => { clearTimeout(timer); reject(new ServerScriptError(error.message)); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr, timedOut }); });
    child.stdin.end(options.input === undefined ? script : `${script}\n${options.input}`);
  });
};

/** ssh joins remote argv with spaces into one shell line, so each already-safe arg is single-quoted. */
function shellQuote(arg: string): string { return `'${arg.replace(/'/g, `'\\''`)}'`; }

/**
 * Scripts print one JSON object on their last stdout line. Everything before it
 * is progress text for the step log.
 */
export function lastJson<T>(result: RunResult): T {
  const lines = result.stdout.trim().split("\n");
  const last = lines[lines.length - 1] ?? "";
  try { return JSON.parse(last) as T; }
  catch { throw new ServerScriptError(result.timedOut ? "The server took too long to answer." : `The server script failed (exit ${result.code}).`, result); }
}
