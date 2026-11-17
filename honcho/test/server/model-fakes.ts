// Fakes for the server slices: a profile, a Runner that records every call, and a ChangeContext.
import type { RunOptions, Runner } from "../../lib/server/ssh";
import type { ChangeContext, ServerProfile } from "../../lib/server/types";

export const profile = (over: Partial<ServerProfile> = {}): ServerProfile => ({
  target: "root@example-server", layout: "native-systemd", hostname: "example-server", honchoVersion: "3.6.1",
  envFile: "/etc/honcho/honcho.env", envSet: [],
  services: [
    { role: "api", unit: "honcho-api.service", active: "active", enabled: true, since: null },
    { role: "deriver", unit: "honcho-deriver.service", active: "active", enabled: true, since: null },
    { role: "embeddings", unit: "honcho-embeddings.service", active: "active", enabled: true, since: null },
  ],
  updater: null, diskFreeBytes: null, probedAt: "2026-11-16T00:00:00Z", ...over,
});

interface Call { target: string; script: string; options: RunOptions }
export function fakeRunner(answer: (script: string, options: RunOptions) => string | { code?: number; stdout: string }): { runner: Runner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: Runner = async (target, script, options = {}) => {
    calls.push({ target, script, options });
    const a = answer(script, options);
    const r = typeof a === "string" ? { stdout: a } : a;
    return { code: r.code ?? 0, stdout: r.stdout, stderr: "", timedOut: false };
  };
  return { runner, calls };
}

export function context(runner: Runner, over: Partial<ChangeContext> = {}): ChangeContext & { logs: string[] } {
  const logs: string[] = [];
  return { runner, target: "root@example-server", profile: profile(), log: (t) => logs.push(t), signal: new AbortController().signal, secret: async () => null, logs, ...over };
}

