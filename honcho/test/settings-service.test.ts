import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createDeps } from "../lib/deps";
import { DEFAULT_HOOK_BUDGET_MS, PLAIN_SETTING_DESCRIPTORS, SETTING_DESCRIPTORS, SETTINGS_POINTER, defineSettings } from "../lib/settings";
import { createSettingsService } from "../lib/settings-service";
import { rpcInputs } from "../lib/rpc-server";

// Synthetic values only (test/secret-scan.test.ts scans fixtures).
const FILE_KEY = "file-key-synthetic-0001";
const BB_KEY = "bb-key-synthetic-0002";

const dirs: string[] = [];
const disposers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const d of disposers.splice(0)) await d();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function setup(file: unknown, stored: Record<string, string | number | boolean> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "honcho-settings-")); dirs.push(dir);
  const configPath = join(dir, "config.json");
  await writeFile(configPath, JSON.stringify(file));
  const { bb, harness } = createFakePluginHost({ pluginId: "honcho", settings: stored });
  disposers.push(() => harness.lifecycle.dispose());
  const settings = defineSettings(bb);
  const deps = createDeps(bb, { settings, configPath });
  const replaceKey = vi.fn(async (apiKey: string | null) => { await settings.experimental_set({ apiKey }); });
  const service = createSettingsService({ settings, config: () => deps.config(), isCloud: () => deps.isCloud(), replaceKey, configPath });
  const byKey = async () => Object.fromEntries((await service.list()).map((v) => [v.key, v]));
  return { service, settings, replaceKey, byKey };
}

describe("settings.get", () => {
  it("lists every setting in descriptor order with plain labels", async () => {
    const { service } = await setup({});
    const list = await service.list();
    expect(list.map((v) => v.key)).toEqual(Object.keys(SETTING_DESCRIPTORS));
    for (const v of list) {
      expect(v.description).not.toContain(SETTINGS_POINTER);
      expect(`${v.label} ${v.description}`).not.toMatch(/\b(peers?|tokens?|harness|scope|conclusions?)\b/i);
    }
  });

  it("says where each value comes from: the file, a bb override, or the default", async () => {
    const { byKey } = await setup(
      { baseUrl: "https://honcho.example.org", workspace: "fileworkspace" },
      { workspace: "bbworkspace", hookBudgetMs: 900 },
    );
    const v = await byKey();
    expect(v.baseUrl).toMatchObject({ value: "https://honcho.example.org", source: "config-file", fileValue: "https://honcho.example.org" });
    expect(v.workspace).toMatchObject({ value: "bbworkspace", source: "bb", fileValue: "fileworkspace" });
    expect(v.peerName).toMatchObject({ value: "hermy", source: "default", fileValue: null });
    expect(v.preset).toMatchObject({ value: "self-hosted", source: "default" });
    expect(v.hookBudgetMs).toMatchObject({ value: 900, source: "bb", defaultValue: DEFAULT_HOOK_BUDGET_MS });
    expect(v.captureRequiresSwitchover).toMatchObject({ value: true, source: "default" });
    expect(v.backfillMessagesPerMinute).toMatchObject({ value: 300, source: "default" });
    expect(v.preset!.options).toEqual([{ value: "cloud", label: "Honcho cloud" }, { value: "self-hosted", label: "Your own server" }]);
  });

  it("reads the claude_code host block of the file first", async () => {
    const { byKey } = await setup({ peerName: "top", hosts: { claude_code: { peerName: "hostpeer" } } });
    expect((await byKey()).peerName).toMatchObject({ value: "hostpeer", source: "config-file" });
  });

  it("never returns a key, from the file or from bb, only whether one is set", async () => {
    const fromFile = await setup({ baseUrl: "https://honcho.example.org", apiKey: FILE_KEY, hosts: { claude_code: { apiKey: FILE_KEY } } });
    const fileList = await fromFile.service.list();
    expect(JSON.stringify(fileList)).not.toContain(FILE_KEY);
    expect(fileList.find((v) => v.key === "apiKey")).toMatchObject({ value: null, secret: true, isSet: true, source: "config-file" });
    expect(fileList.find((v) => v.key === "apiKey")).not.toHaveProperty("fileValue");

    const fromBb = await setup({ baseUrl: "https://honcho.example.org", apiKey: FILE_KEY }, { apiKey: BB_KEY });
    const bbList = await fromBb.service.list();
    expect(JSON.stringify(bbList)).not.toContain(BB_KEY);
    expect(JSON.stringify(bbList)).not.toContain(FILE_KEY);
    expect(bbList.find((v) => v.key === "apiKey")).toMatchObject({ value: null, isSet: true, source: "bb" });

    const none = await setup({ baseUrl: "https://honcho.example.org" });
    expect((await none.service.list()).find((v) => v.key === "apiKey")).toMatchObject({ isSet: false, source: "default" });
  });

  it("still answers when the effective config can't be built", async () => {
    const { byKey } = await setup({ baseUrl: "https://honcho.example.org" }, { baseUrl: "ftp://nope" });
    expect((await byKey()).baseUrl).toMatchObject({ value: "ftp://nope", source: "bb" });
  });
});

describe("settings.set and settings.reset", () => {
  it("saves a bb override, and reset drops it so the file applies again", async () => {
    const { service, byKey } = await setup({ baseUrl: "https://honcho.example.org", workspace: "fileworkspace" });
    const after = await service.set("workspace", " mine ");
    expect(after.find((v) => v.key === "workspace")).toMatchObject({ value: "mine", source: "bb" });
    await service.reset("workspace");
    expect((await byKey()).workspace).toMatchObject({ value: "fileworkspace", source: "config-file" });
  });

  it("treats an empty text value as a reset", async () => {
    const { service, byKey } = await setup({ baseUrl: "https://honcho.example.org" }, { peerName: "someone" });
    await service.set("peerName", "  ");
    expect((await byKey()).peerName).toMatchObject({ value: "hermy", source: "default" });
  });

  it("saves booleans, numbers and selects, and reset returns to the default", async () => {
    const { service, byKey } = await setup({ baseUrl: "https://honcho.example.org" });
    await service.set("captureRequiresSwitchover", false);
    await service.set("backfillMessagesPerMinute", 60);
    await service.set("preset", "cloud");
    let v = await byKey();
    expect(v.captureRequiresSwitchover).toMatchObject({ value: false, source: "bb" });
    expect(v.backfillMessagesPerMinute).toMatchObject({ value: 60, source: "bb" });
    expect(v.preset).toMatchObject({ value: "cloud", source: "bb" });
    expect(v.baseUrl!.value).toBe("https://api.honcho.dev");
    await service.reset("captureRequiresSwitchover");
    await service.reset("preset");
    v = await byKey();
    expect(v.captureRequiresSwitchover).toMatchObject({ value: true, source: "default" });
    expect(v.preset).toMatchObject({ value: "self-hosted", source: "default" });
  });

  it("refuses wrong types, bad addresses, bad names and out-of-range numbers, and saves nothing", async () => {
    const { service, settings } = await setup({ baseUrl: "https://honcho.example.org" });
    await expect(service.set("hookBudgetMs", "fast")).rejects.toThrow(/number/);
    await expect(service.set("baseUrl", "https://user:pw@honcho.example.org")).rejects.toThrow(/http/);
    await expect(service.set("baseUrl", "ftp://honcho.example.org")).rejects.toThrow(/http/);
    await expect(service.set("workspace", "two words")).rejects.toThrow(/letters/);
    await expect(service.set("preset", "elsewhere")).rejects.toThrow(/choose/);
    await expect(service.set("hookBudgetMs", 60_000)).rejects.toThrow(/not saved/);
    await expect(service.set("backfillMessagesPerMinute", -1)).rejects.toThrow(/not saved/);
    const stored = await settings.get();
    expect(stored.baseUrl).toBeUndefined();
    expect(stored.workspace).toBeUndefined();
    expect(stored.hookBudgetMs).toBe(DEFAULT_HOOK_BUDGET_MS);
  });

  it("takes a server login only as user@host, a host name or local", async () => {
    const { service, settings, byKey } = await setup({});
    expect((await byKey()).serverSsh).toMatchObject({ label: "Server login (SSH)", value: null, source: "default" });
    for (const bad of ["-oProxyCommand=x", "root@host; rm", "a b", "user@"]) await expect(service.set("serverSsh", bad)).rejects.toThrow(/user@host/);
    expect((await settings.get()).serverSsh).toBeUndefined();
    await service.set("serverSsh", " root@srv1 ");
    expect((await byKey()).serverSsh).toMatchObject({ value: "root@srv1", source: "bb" });
    await service.set("serverSsh", "local");
    await service.set("serverSsh", "");
    expect((await byKey()).serverSsh).toMatchObject({ value: null, source: "default" });
  });

  it("sends the key through the tested key replacement, never a plain write", async () => {
    const { service, replaceKey } = await setup({ baseUrl: "https://honcho.example.org" });
    const after = await service.set("apiKey", BB_KEY);
    expect(replaceKey).toHaveBeenCalledWith(BB_KEY);
    expect(JSON.stringify(after)).not.toContain(BB_KEY);
    await service.reset("apiKey");
    expect(replaceKey).toHaveBeenLastCalledWith(null);
  });

  it("only accepts known keys at the rpc boundary", () => {
    expect(rpcInputs["settings.set"].safeParse({ key: "workspace", value: "x" }).success).toBe(true);
    expect(rpcInputs["settings.set"].safeParse({ key: "nope", value: "x" }).success).toBe(false);
    expect(rpcInputs["settings.reset"].safeParse({ key: "apiKey" }).success).toBe(true);
    expect(rpcInputs["settings.set"].safeParse({ key: "workspace", value: { a: 1 } }).success).toBe(false);
  });
});

describe("bb's plugin settings page", () => {
  it("ends every description with a pointer to Memory › Settings", () => {
    for (const [key, d] of Object.entries(SETTING_DESCRIPTORS)) {
      expect(d.description).toBe(`${PLAIN_SETTING_DESCRIPTORS[key as keyof typeof PLAIN_SETTING_DESCRIPTORS].description} Also in Memory › Settings.`);
    }
  });
});
