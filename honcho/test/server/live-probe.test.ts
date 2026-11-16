// Opt-in: HONCHO_R6_LIVE_PROBE=root@hd02 npx vitest run test/server/live-probe.test.ts
// Runs only the read-only probe against a real server and prints the profile it returned.
import { describe, expect, it } from "vitest";
import { probeServer } from "../../lib/server/probe";
import { runScript } from "../../lib/server/ssh";
import { serverProblems } from "../../lib/server/status";

const target = process.env.HONCHO_R6_LIVE_PROBE;

describe.skipIf(!target)("live read-only probe", () => {
  it("returns a profile with names only", async () => {
    const profile = await probeServer(runScript, target!, { workspace: process.env.HONCHO_R6_LIVE_WORKSPACE });
    console.log(JSON.stringify({ profile, problems: serverProblems(profile) }, null, 2));
    expect(["native-systemd", "podman", "none"]).toContain(profile.layout);
    for (const name of profile.envSet) expect(name).toMatch(/^[A-Z][A-Z0-9_]*$/);
  }, 60_000);
});
