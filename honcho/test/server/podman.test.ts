import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PODMAN_DEFAULTS, PODMAN_IMAGES, PODMAN_LABEL, baseEnv, layoutNames, layoutPayload, podmanLayout, quadletFiles } from "../../lib/server/podman";
import * as scripts from "../../lib/server/scripts/podman";

const file = (files: ReturnType<typeof quadletFiles>, name: string) => files.find(f => f.name === name)!.content;

describe("podman layout", () => {
  it("fills defaults: user honcho, prefix honcho-, API on 127.0.0.1:8000, pinned images, bge-large", () => {
    const l = podmanLayout();
    expect(l).toEqual(PODMAN_DEFAULTS);
    expect(l.user).toBe("honcho");
    expect(l.bindAddress).toBe("127.0.0.1");
    expect(l.embeddingModel).toBe("BAAI/bge-large-en-v1.5");
    for (const image of Object.values(PODMAN_IMAGES)) expect(image).toMatch(/:[A-Za-z0-9._-]+$/), expect(image).not.toMatch(/:latest$/);
    expect(PODMAN_IMAGES.embeddings).toMatch(/text-embeddings-inference:cpu-/);
    expect(PODMAN_IMAGES.postgres).toMatch(/pgvector/);
  });

  it("rejects bad values with plain words", () => {
    expect(() => podmanLayout({ user: "Root;rm" })).toThrow(/user name/);
    expect(() => podmanLayout({ prefix: "honcho" })).toThrow(/end with -/);
    expect(() => podmanLayout({ bindAddress: "example.com" })).toThrow(/IPv4/);
    expect(() => podmanLayout({ apiPort: 80 })).toThrow(/1024/);
    expect(() => podmanLayout({ images: { honcho: "bad image" } })).toThrow(/honcho image/);
    expect(() => podmanLayout({ embeddingModel: "no-owner" })).toThrow(/owner\/name/);
  });

  it("generates one network, three volumes and five containers, all labelled and prefixed", () => {
    const l = podmanLayout({ prefix: "honcho-r6test-", apiPort: 18000 });
    const files = quadletFiles(l);
    const n = layoutNames(l.prefix);
    expect(files.map(f => f.name).sort()).toEqual([...n.quadletFiles].sort());
    for (const f of files) {
      expect(f.name.startsWith("honcho-r6test-")).toBe(true);
      expect(f.content).toContain(`Label=${PODMAN_LABEL}`);
    }
    for (const role of ["db", "cache", "embeddings", "api", "deriver"]) {
      const c = file(files, `honcho-r6test-${role}.container`);
      expect(c).toContain(`ContainerName=honcho-r6test-${role}`);
      expect(c).toContain("Network=honcho-r6test-net.network");
      expect(c).toContain("WantedBy=default.target");
    }
    // Only the API is published.
    expect(files.filter(f => f.content.includes("PublishPort=")).map(f => f.name)).toEqual(["honcho-r6test-api.container"]);
    expect(file(files, "honcho-r6test-api.container")).toContain("PublishPort=127.0.0.1:18000:8000");
  });

  it("wires each service the way upstream runs it", () => {
    const files = quadletFiles(podmanLayout());
    const db = file(files, "honcho-db.container");
    expect(db).toContain(`Image=${PODMAN_IMAGES.postgres}`);
    expect(db).toContain("Volume=honcho-db.volume:/var/lib/postgresql/data");
    expect(db).toContain("EnvironmentFile=%h/.config/honcho/honcho-db.env");
    expect(db).toMatch(/HealthCmd=pg_isready/);
    expect(db).toContain("Notify=healthy");
    expect(file(files, "honcho-cache.container")).toMatch(/Image=docker\.io\/valkey\/valkey:/);
    const tei = file(files, "honcho-embeddings.container");
    expect(tei).toContain("--model-id BAAI/bge-large-en-v1.5");
    expect(tei).toContain("--port 8081");
    expect(tei).toContain("Volume=honcho-models.volume:/data");
    const api = file(files, "honcho-api.container");
    expect(api).toContain(`Image=${PODMAN_IMAGES.honcho}`);
    expect(api).toContain("EnvironmentFile=%h/.config/honcho/honcho-api.env");
    expect(api).toMatch(/provision_db\.py && python scripts\/configure_embeddings\.py --yes && exec fastapi run/);
    expect(api).toContain("Requires=honcho-db.service honcho-cache.service");
    const deriver = file(files, "honcho-deriver.container");
    expect(deriver).toContain("Exec=python -m src.deriver");
    expect(deriver).toContain("After=honcho-db.service honcho-cache.service honcho-api.service");
  });

  it("opens the API on another address and port only when asked", () => {
    const api = file(quadletFiles(podmanLayout({ bindAddress: "0.0.0.0", apiPort: 9000 })), "honcho-api.container");
    expect(api).toContain("PublishPort=0.0.0.0:9000:8000");
  });

  it("puts only non-secret settings in the env template", () => {
    const env = baseEnv(podmanLayout({ prefix: "x-" }));
    expect(env).toContain("AUTH_USE_AUTH=true");
    expect(env).toContain("CACHE_URL=redis://x-cache:6379/0?suppress=true");
    expect(env).toContain("EMBEDDING_MODEL_CONFIG__OVERRIDES__BASE_URL=http://x-embeddings:8081/v1");
    expect(env).toContain("EMBEDDING_VECTOR_DIMENSIONS=1024");
    expect(env).toContain(`EMBEDDING_MODEL_CONFIG__MODEL=${PODMAN_DEFAULTS.embeddingModel}`);
    for (const secret of ["AUTH_JWT_SECRET", "DB_CONNECTION_URI", "PASSWORD", "EMBEDDING_LOCAL_API_KEY="]) expect(env).not.toContain(secret);
  });

  it("frames the files for the write step, with the env template only for new servers", () => {
    const decode = (payload: string) => payload.trim().split("\n").map(line => {
      const [dir, name, b64] = line.split(" ");
      return { dir, name, content: Buffer.from(b64!, "base64").toString("utf8") };
    });
    const l = podmanLayout({ prefix: "honcho-r6test-" });
    const fresh = decode(layoutPayload(l, true));
    expect(fresh.filter(f => f.dir === "quadlet")).toHaveLength(9);
    expect(fresh.find(f => f.name === "honcho-r6test-api.env.base")?.content).toBe(baseEnv(l));
    expect(JSON.parse(fresh.find(f => f.name === "honcho-r6test-layout.json")!.content)).toMatchObject({ managedBy: "bb", user: "honcho", apiPort: 8000 });
    expect(decode(layoutPayload(l, false)).some(f => f.name.endsWith(".base"))).toBe(false);
    for (const f of fresh) expect(f.name.startsWith("honcho-r6test-")).toBe(true);
  });
});

describe("podman scripts", () => {
  const all = Object.entries(scripts) as Array<[string, string]>;

  it("are valid bash with no leftover placeholders", () => {
    const dir = mkdtempSync(join(tmpdir(), "honcho-scripts-"));
    try {
      for (const [name, text] of all) {
        expect(text, name).not.toContain("#{");
        expect(text, name).toContain('PAYLOAD=$(cat); __main "$@" </dev/null; exit $?');
        const path = join(dir, `${name}.sh`);
        writeFileSync(path, text);
        execFileSync("bash", ["-n", path]);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("reject a bad user or prefix before doing anything", () => {
    const run = (args: string[]) => execFileSync("bash", ["-s", "--", ...args], { input: scripts.LIST_BACKUPS_SCRIPT, encoding: "utf8" }).trim();
    const fails = (args: string[]) => { try { run(args); return null; } catch (e) { return JSON.parse(String((e as { stdout: string }).stdout).trim().split("\n").pop()!); } };
    expect(fails(["Bad;user", "honcho-"])).toEqual({ ok: false, error: "The user name isn't valid." });
    expect(fails(["honcho", "nodash"])).toEqual({ ok: false, error: "The name prefix isn't valid." });
    expect(fails(["no-such-user-r6", "honcho-"])).toEqual({ ok: false, error: "The user no-such-user-r6 doesn't exist on the server." });
  });

  it("never echo, log or return the generated secrets", () => {
    // Secrets are only ever printf'd into a pipe to wfile (a 0600 file), never echoed, failed with or put in JSON.
    for (const [name, text] of all) {
      for (const line of text.split("\n")) {
        if (!/\$\{?(pw|jwt|ek|PGW)\b/.test(line)) continue;
        expect(`${name}: ${line}`).not.toMatch(/\becho\b|\bfail\b|jstr|"ok":/);
      }
      for (const v of ["pw", "jwt", "ek"]) if (text.includes(`$${v}"`)) expect(text, name).toMatch(/\| wfile "\$SD\/\$\{P\}(api|db)\.env"/);
    }
  });

  it("only the key script prints a key, on its last line", () => {
    const printsKey = all.filter(([, text]) => /"key":/.test(text)).map(([name]) => name);
    expect(printsKey).toEqual(["KEY_SCRIPT"]);
  });
});
