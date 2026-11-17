import { chmodSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createModelsHandler, modelsView, providerKeyPrompt, readModels } from "../../lib/server/models";
import { presetChanges } from "../../lib/server/model-presets";
import {
  ENV_BACKUP_SCRIPT, ENV_RESTORE_SCRIPT, ENV_WRITE_SCRIPT, MODELS_READ_SCRIPT, SECRET_NAME, SERVICES_RESTART_SCRIPT, printableNames,
} from "../../lib/server/scripts/models";
import { runScript } from "../../lib/server/ssh";
import { context, fakeRunner, profile } from "./model-fakes";

// Synthetic, low-entropy stand-ins for secrets (the secret scan test reads this file too).
const PROVIDER_VALUE = ["fake", "provider", "value", "alpha", "bravo"].join("-");
const JWT_SECRET_VALUE = ["fake", "signing", "secret", "charlie"].join("-");
const DB_PASSWORD_VALUE = ["fake", "db", "password", "delta"].join("-");

const tempEnv = (text: string) => {
  const dir = mkdtempSync(join(tmpdir(), "honcho-models-"));
  const file = join(dir, "honcho.env");
  writeFileSync(file, text);
  chmodSync(file, 0o600);
  return { dir, file };
};

const ENV_TEXT = [
  "# managed by hand",
  "AUTH_USE_AUTH=true",
  `AUTH_JWT_SECRET=${JWT_SECRET_VALUE}`,
  `POSTGRES_PASSWORD=${DB_PASSWORD_VALUE}`,
  `DB_CONNECTION_URI=postgresql+psycopg://honcho:${DB_PASSWORD_VALUE}@localhost/honcho`,
  `LLM_OPENAI_API_KEY="${PROVIDER_VALUE}"`,
  "DERIVER_MODEL_CONFIG__TRANSPORT=openai",
  "DERIVER_MODEL_CONFIG__MODEL=gpt-5.4-mini",
  "DERIVER_MODEL_CONFIG__OVERRIDES__BASE_URL=https://llm.example.test/v1",
  "DERIVER_MODEL_CONFIG__OVERRIDES__API_KEY_ENV=LLM_OPENAI_API_KEY",
  `SUMMARY_MODEL_CONFIG__OVERRIDES__API_KEY_ENV=${PROVIDER_VALUE}`,
  `SUMMARY_MODEL_CONFIG__MODEL=sk-${PROVIDER_VALUE}`,
  "DIALECTIC_LEVELS__low__MODEL_CONFIG__MODEL=small-model",
  `DIALECTIC_LEVELS__low__MAX_OUTPUT_TOKENS=${900}`,
  "EMBEDDING_MODEL_CONFIG__MODEL=bge-large",
  `EMBEDDING_LOCAL_API_KEY=${PROVIDER_VALUE}`,
  "UNRELATED=keep me exactly",
  "",
].join("\n");

describe("model settings: names", () => {
  it("treats credentials as secret but not token limits", () => {
    for (const n of ["LLM_OPENAI_API_KEY", "AUTH_JWT_SECRET", "POSTGRES_PASSWORD", "DERIVER_MODEL_CONFIG__OVERRIDES__API_KEY_ENV", "DB_CONNECTION_URI", "CACHE_URL", "SOME_TOKEN", "AUTH_USE_AUTH"]) expect(SECRET_NAME.test(n), n).toBe(true);
    for (const n of ["DERIVER_MODEL_CONFIG__MAX_OUTPUT_TOKENS", "DERIVER_MODEL_CONFIG__MODEL", "EMBEDDING_MODEL_CONFIG__OVERRIDES__BASE_URL"]) expect(SECRET_NAME.test(n), n).toBe(false);
    expect(printableNames().filter((n) => SECRET_NAME.test(n))).toEqual([]);
  });
});

describe("model settings: the read script", () => {
  it("never prints a secret-looking variable's value, only whether it is set", async () => {
    const { file } = tempEnv(ENV_TEXT);
    const result = await runScript("local", MODELS_READ_SCRIPT, { args: [file] });
    expect(result.code).toBe(0);
    const out = result.stdout + result.stderr;
    for (const secret of [PROVIDER_VALUE, JWT_SECRET_VALUE, DB_PASSWORD_VALUE]) expect(out).not.toContain(secret);
    const parsed = JSON.parse(result.stdout.trim().split("\n").pop()!);
    expect(parsed.secrets).toMatchObject({ LLM_OPENAI_API_KEY: true, AUTH_JWT_SECRET: true, POSTGRES_PASSWORD: true, EMBEDDING_LOCAL_API_KEY: true });
    expect(parsed.values).toMatchObject({ DERIVER_MODEL_CONFIG__MODEL: "gpt-5.4-mini", DERIVER_MODEL_CONFIG__OVERRIDES__BASE_URL: "https://llm.example.test/v1", DIALECTIC_LEVELS__low__MAX_OUTPUT_TOKENS: "900" });
    // An allowlisted field holding something key-shaped is withheld; a key-name field holding a value is not echoed.
    expect(parsed.hidden).toContain("SUMMARY_MODEL_CONFIG__MODEL");
    expect(parsed.keyRefs.SUMMARY_MODEL_CONFIG__OVERRIDES__API_KEY_ENV).toEqual({ ref: null, refSet: false });
    expect(parsed.keyRefs.DERIVER_MODEL_CONFIG__OVERRIDES__API_KEY_ENV).toEqual({ ref: "LLM_OPENAI_API_KEY", refSet: true });
    expect(Object.keys(parsed.values)).not.toContain("UNRELATED");
  });

  it("builds one row per job in plain words, with defaults and key status", async () => {
    const { file } = tempEnv(ENV_TEXT);
    const view = await readModels(runScript, profile({ target: "local", envFile: file }));
    expect(view.jobs.map((j) => j.label)).toEqual([
      "Processing", "Answers, minimal reasoning", "Answers, low reasoning", "Answers, medium reasoning", "Answers, high reasoning", "Answers, most reasoning",
      "Summaries", "Consolidation, checking facts", "Consolidation, finding patterns", "Profile card", "Embeddings",
    ]);
    const processing = view.jobs.find((j) => j.id === "processing")!;
    expect(processing).toMatchObject({ model: "gpt-5.4-mini", baseUrl: "https://llm.example.test/v1", key: { variable: "LLM_OPENAI_API_KEY", set: true }, usesDefault: false });
    expect(view.jobs.find((j) => j.id === "answers-low")).toMatchObject({ model: "small-model", maxOutputTokens: "900" });
    expect(view.jobs.find((j) => j.id === "consolidation-induction")).toMatchObject({ model: "gpt-5.4-mini", usesDefault: true });
    expect(view.jobs.find((j) => j.id === "embeddings")).toMatchObject({ model: "bge-large", transport: "openai" });
    expect(view.authOn).toBe(true);
    expect(view.providerKeys).toEqual([{ name: "EMBEDDING_LOCAL_API_KEY", set: true }, { name: "LLM_OPENAI_API_KEY", set: true }]);
    const json = JSON.stringify(view);
    for (const secret of [PROVIDER_VALUE, JWT_SECRET_VALUE, DB_PASSWORD_VALUE]) expect(json).not.toContain(secret);
  });

  it("refuses servers bb doesn't run and reports read failures in plain words", () => {
    expect(() => modelsView(profile({ layout: "none" }), { ok: true })).toThrow(/doesn't run this server/);
    expect(() => modelsView(profile(), { ok: false, error: "no-python" })).toThrow(/python3/);
  });
});

describe("model settings: env file scripts", () => {
  it("backs up 0600, edits only the named variables, and restores", async () => {
    const { dir, file } = tempEnv(ENV_TEXT);
    const backup = JSON.parse((await runScript("local", ENV_BACKUP_SCRIPT, { args: [file] })).stdout).backup as string;
    expect(backup.startsWith(`${file}.bak-`)).toBe(true);
    expect(statSync(backup).mode & 0o777).toBe(0o600);
    const write = await runScript("local", ENV_WRITE_SCRIPT, { args: [file], input: JSON.stringify({ set: { DERIVER_MODEL_CONFIG__MODEL: "other-model", LLM_ANTHROPIC_API_KEY: PROVIDER_VALUE }, unset: ["DIALECTIC_LEVELS__low__MODEL_CONFIG__MODEL"] }) });
    expect(write.stdout).not.toContain(PROVIDER_VALUE);
    expect(JSON.parse(write.stdout).changed).toEqual(["DERIVER_MODEL_CONFIG__MODEL", "DIALECTIC_LEVELS__low__MODEL_CONFIG__MODEL", "LLM_ANTHROPIC_API_KEY"]);
    const after = readFileSync(file, "utf8");
    expect(after).toContain("DERIVER_MODEL_CONFIG__MODEL=other-model\n");
    expect(after).not.toContain("DIALECTIC_LEVELS__low__MODEL_CONFIG__MODEL");
    expect(after).toContain(`LLM_ANTHROPIC_API_KEY=${PROVIDER_VALUE}\n`);
    for (const line of ENV_TEXT.split("\n").filter((l) => l && !l.startsWith("DERIVER_MODEL_CONFIG__MODEL") && !l.startsWith("DIALECTIC_LEVELS__low__MODEL_CONFIG__MODEL"))) expect(after).toContain(line);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).filter((n) => n.startsWith(".honcho-env-"))).toEqual([]);
    expect(JSON.parse((await runScript("local", ENV_RESTORE_SCRIPT, { args: [file, backup] })).stdout)).toEqual({ ok: true });
    expect(readFileSync(file, "utf8")).toBe(ENV_TEXT);
    expect(JSON.parse((await runScript("local", ENV_RESTORE_SCRIPT, { args: [file, "/etc/passwd"] })).stdout).ok).toBe(false);
    expect(JSON.parse((await runScript("local", ENV_RESTORE_SCRIPT, { args: [file, `${file}.bak-/../../x`] })).stdout).ok).toBe(false);
  });

  it("refuses a value with a newline", async () => {
    const { file } = tempEnv(ENV_TEXT);
    const write = await runScript("local", ENV_WRITE_SCRIPT, { args: [file], input: JSON.stringify({ set: { DERIVER_MODEL_CONFIG__MODEL: "a\nINJECTED=1" } }) });
    expect(JSON.parse(write.stdout)).toEqual({ ok: false, error: "bad-input" });
    expect(readFileSync(file, "utf8")).toBe(ENV_TEXT);
  });
});

describe("the models change", () => {
  const answers = (over: { restart?: string } = {}) => (script: string) => {
    if (script === ENV_BACKUP_SCRIPT) return '{"ok":true,"backup":"/etc/honcho/honcho.env.bak-20261116T000000Z"}';
    if (script === ENV_WRITE_SCRIPT) return '{"ok":true,"changed":["DERIVER_MODEL_CONFIG__MODEL","LLM_OPENAI_API_KEY"]}';
    if (script === SERVICES_RESTART_SCRIPT) return over.restart ?? '{"ok":true,"states":{"honcho-api.service":"active","honcho-deriver.service":"active"}}';
    if (script === ENV_RESTORE_SCRIPT) return '{"ok":true}';
    throw new Error("unexpected script");
  };

  it("plans by name only and sends the key over stdin, never in args, logs or the plan", async () => {
    const handler = createModelsHandler({ readProviderKey: async (name) => (name === "LLM_OPENAI_API_KEY" ? PROVIDER_VALUE : null) });
    const input = handler.parse({ set: { DERIVER_MODEL_CONFIG__MODEL: "other-model" }, keys: [{ name: "LLM_OPENAI_API_KEY" }] });
    const plan = handler.plan(input, profile());
    expect(JSON.stringify(plan)).not.toContain(PROVIDER_VALUE);
    expect(JSON.stringify(plan)).toContain("LLM_OPENAI_API_KEY");
    expect(plan.steps.map((s) => s.id)).toEqual(["backup", "write", "restart", "health"]);
    const { runner, calls } = fakeRunner(answers());
    const ctx = context(runner);
    for (const step of plan.steps) await handler.run(step.id, input, ctx);
    const write = calls.find((c) => c.script === ENV_WRITE_SCRIPT)!;
    expect(write.options.args).toEqual(["/etc/honcho/honcho.env"]);
    expect(JSON.parse(write.options.input!)).toEqual({ set: { DERIVER_MODEL_CONFIG__MODEL: "other-model", LLM_OPENAI_API_KEY: PROVIDER_VALUE }, unset: [] });
    for (const c of calls) expect(JSON.stringify(c.options.args)).not.toContain(PROVIDER_VALUE);
    expect(calls.find((c) => c.script === SERVICES_RESTART_SCRIPT)!.options.args).toEqual(["native-systemd", "honcho-api.service", "honcho-deriver.service"]);
    expect(ctx.logs.join("\n")).not.toContain(PROVIDER_VALUE);
  });

  it("puts the copy back and restarts when the restart fails", async () => {
    const handler = createModelsHandler();
    const input = handler.parse({ set: { DERIVER_MODEL_CONFIG__MODEL: "other-model" } });
    let restarts = 0;
    const { runner, calls } = fakeRunner((script) => {
      if (script === SERVICES_RESTART_SCRIPT) return restarts++ === 0 ? '{"ok":false,"error":"not-active","states":{"honcho-api.service":"failed"}}' : '{"ok":true,"states":{"honcho-api.service":"active"}}';
      return answers()(script);
    });
    const ctx = context(runner);
    await handler.run("backup", input, ctx);
    await handler.run("write", input, ctx);
    await expect(handler.run("restart", input, ctx)).rejects.toThrow(/didn't come back: honcho-api.service failed/);
    await handler.rollback!(input, ctx, ["write", "backup"]);
    const restore = calls.find((c) => c.script === ENV_RESTORE_SCRIPT)!;
    expect(restore.options.args).toEqual(["/etc/honcho/honcho.env", "/etc/honcho/honcho.env.bak-20261116T000000Z"]);
    expect(restarts).toBe(2);
  });

  it("fails the write step in plain words when the key wasn't entered", async () => {
    const handler = createModelsHandler({ readProviderKey: async () => null });
    const input = handler.parse({ keys: [{ name: "LLM_OPENAI_API_KEY" }] });
    const { runner } = fakeRunner(answers());
    await expect(handler.run("write", input, context(runner))).rejects.toThrow(/hasn't been entered/);
  });

  it("validates input: only model settings, safe values, provider key names", () => {
    const handler = createModelsHandler();
    expect(() => handler.parse({ set: { AUTH_JWT_SECRET: "x" } })).toThrow();
    expect(() => handler.parse({ set: { UNRELATED: "x" } })).toThrow();
    expect(() => handler.parse({ set: { DERIVER_MODEL_CONFIG__MODEL: "has space" } })).toThrow();
    expect(() => handler.parse({ set: { DERIVER_MODEL_CONFIG__OVERRIDES__API_KEY_ENV: "not a name" } })).toThrow();
    expect(() => handler.parse({ keys: [{ name: "AUTH_JWT_API_KEY" }] })).toThrow();
    expect(() => handler.parse({})).toThrow(/Nothing to change/);
    expect(() => handler.plan(handler.parse({ set: { DERIVER_MODEL_CONFIG__MODEL: "m" } }), profile({ layout: "none" }))).toThrow(/doesn't run this server/);
  });

  it("works for podman with the profile's env file and user units", async () => {
    const handler = createModelsHandler();
    const p = profile({ layout: "podman", envFile: "/home/honcho/.config/honcho/honcho.env", services: [{ role: "api", unit: "honcho-r6test-api.service", active: "active", enabled: true, since: null }, { role: "deriver", unit: "honcho-r6test-deriver.service", active: "active", enabled: true, since: null }] });
    const input = handler.parse({ set: { DERIVER_MODEL_CONFIG__MODEL: "m" } });
    const { runner, calls } = fakeRunner(answers());
    const ctx = context(runner, { profile: p });
    for (const step of handler.plan(input, p).steps) await handler.run(step.id, input, ctx);
    expect(calls[0].options.args).toEqual(["/home/honcho/.config/honcho/honcho.env"]);
    expect(calls.find((c) => c.script === SERVICES_RESTART_SCRIPT)!.options.args).toEqual(["podman", "honcho-r6test-api.service", "honcho-r6test-deriver.service"]);
  });
});

describe("presets and the key prompt", () => {
  it("applies one endpoint to every text job, embeddings only when asked", () => {
    const set = presetChanges({ baseUrl: "https://llm.example.test/v1", model: "m", keyVariable: "LLM_OPENAI_API_KEY" });
    expect(set.DERIVER_MODEL_CONFIG__MODEL).toBe("m");
    expect(set["DIALECTIC_LEVELS__max__MODEL_CONFIG__OVERRIDES__BASE_URL"]).toBe("https://llm.example.test/v1");
    expect(set.DREAM_INDUCTION_MODEL_CONFIG__OVERRIDES__API_KEY_ENV).toBe("LLM_OPENAI_API_KEY");
    expect(Object.keys(set).some((n) => n.startsWith("EMBEDDING"))).toBe(false);
    const handler = createModelsHandler();
    expect(() => handler.parse({ set })).not.toThrow();
    expect(presetChanges({ baseUrl: "", model: "m", keyVariable: "K_API_KEY", embeddingModel: "e" }).EMBEDDING_MODEL_CONFIG__MODEL).toBe("e");
  });
  it("asks the agent to run bb secret request only, writing to bb's secrets folder", () => {
    const prompt = providerKeyPrompt("LLM_OPENAI_API_KEY", 'Needs "quotes" and $vars');
    expect(prompt).toContain("bb secret request LLM_OPENAI_API_KEY");
    expect(prompt).toContain('--write-env "$HOME/.bb/secrets/honcho-server.env"');
    expect(prompt).not.toContain("$vars");
    expect(() => providerKeyPrompt("rm -rf /", "x")).toThrow();
  });
});

describe("the models change, health", () => {
  it("waits for the API, and a failed check rolls back to the copy", async () => {
    let asks = 0;
    const handler = createModelsHandler({ health: async () => { asks++; if (asks === 1) throw new Error("not listening"); return false; }, wait: { tries: 3, delayMs: 1 } });
    const input = handler.parse({ set: { DERIVER_MODEL_CONFIG__MODEL: "m" } });
    const { runner, calls } = fakeRunner((script) => {
      if (script === ENV_BACKUP_SCRIPT) return '{"ok":true,"backup":"/etc/honcho/honcho.env.bak-20261116T000000Z"}';
      if (script === ENV_WRITE_SCRIPT) return '{"ok":true,"changed":["DERIVER_MODEL_CONFIG__MODEL"]}';
      if (script === SERVICES_RESTART_SCRIPT) return '{"ok":true,"states":{"honcho-api.service":"active"}}';
      return '{"ok":true}';
    });
    const ctx = context(runner);
    for (const step of ["backup", "write", "restart"]) await handler.run(step, input, ctx);
    await expect(handler.run("health", input, ctx)).rejects.toThrow(/didn't answer/);
    expect(asks).toBe(3);
    await handler.rollback!(input, ctx, ["restart", "write", "backup"]);
    expect(calls.filter((c) => c.script === ENV_RESTORE_SCRIPT)).toHaveLength(1);
  });
});
