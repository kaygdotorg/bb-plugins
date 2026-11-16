// Every bb setting the plugin has, defined in one bb.settings.define call.
// bb rejects a key defined twice in one load, so slices never define their
// own: server.ts calls defineSettings once and hands out the views below.
import type { BbPluginApi, PluginSettingDescriptor } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { clampHookBudget, DEFAULT_HOOK_BUDGET_MS, MAX_HOOK_BUDGET_MS, RECALL_SETTING_DESCRIPTORS, type RecallSettings } from "./recall/ports.js";

/** Connection overrides. Empty values inherit from ~/.honcho/config.json; the file stays the zero-config source. */
export const CONNECTION_SETTING_DESCRIPTORS = {
  preset: {
    type: "select", label: "Server type",
    description: "Honcho cloud needs a key; your own server may not. Leave empty to work it out from the server address.",
    options: ["cloud", "self-hosted"], experimental_optionLabels: { cloud: "Honcho cloud", "self-hosted": "Your own server" },
  },
  baseUrl: { type: "string", label: "Server address", description: "Leave empty to use the address in ~/.honcho/config.json. Not used with Honcho cloud." },
  workspace: { type: "string", label: "Workspace", description: "The space on the server that holds your memory. Leave empty to use ~/.honcho/config.json." },
  peerName: { type: "string", label: "Your name", description: "The name memory saves you under. Leave empty to use ~/.honcho/config.json." },
  apiKey: { type: "string", label: "Server key", description: "The key bb signs in to the server with. Leave empty to use the key in ~/.honcho/config.json.", secret: true },
} satisfies Record<string, PluginSettingDescriptor>;

/** How bb reaches the Honcho server it looks after (Q64). Empty: bb doesn't manage a server. */
export const SERVER_SETTING_DESCRIPTORS = {
  serverSsh: {
    type: "string", label: "Server login (SSH)",
    description: "How bb logs in to your Honcho server to look after it, like root@myserver. Type local for this computer. Leave empty if bb shouldn't look after a server.",
  },
} satisfies Record<string, PluginSettingDescriptor>;

export { clampHookBudget, DEFAULT_HOOK_BUDGET_MS, MAX_HOOK_BUDGET_MS };
export const DEFAULT_BACKFILL_RATE = 300;
export const MAX_BACKFILL_RATE = 10_000;

/** Every setting in plain words, as Memory › Settings shows it. */
export const PLAIN_SETTING_DESCRIPTORS = {
  ...CONNECTION_SETTING_DESCRIPTORS,
  ...SERVER_SETTING_DESCRIPTORS,
  ...RECALL_SETTING_DESCRIPTORS,
  captureRequiresSwitchover: {
    type: "boolean" as const, label: "Save only after switch-over",
    description: "Claude Code and Codex chats are saved only once bb restarted them with the old Honcho plugins off, so nothing is saved twice.",
    default: true,
  },
  backfillMessagesPerMinute: {
    type: "number" as const, label: "Import speed (messages per minute)",
    description: "How fast past chats are imported, so memory keeps up with new chats meanwhile.",
    experimental_schema: z.number().positive().max(MAX_BACKFILL_RATE),
    default: DEFAULT_BACKFILL_RATE,
  },
} satisfies Record<string, PluginSettingDescriptor>;
export type SettingKey = keyof typeof PLAIN_SETTING_DESCRIPTORS;

/** bb's own plugin settings page shows these descriptions; each points to the one settings home. */
export const SETTINGS_POINTER = "Also in Memory › Settings.";
function pointed<T extends Record<string, PluginSettingDescriptor>>(descriptors: T): T {
  return Object.fromEntries(Object.entries(descriptors).map(([key, d]) => [key, { ...d, description: `${d.description} ${SETTINGS_POINTER}` }])) as T;
}
export const SETTING_DESCRIPTORS = pointed(PLAIN_SETTING_DESCRIPTORS);

export function defineSettings(bb: Pick<BbPluginApi, "settings">) {
  return bb.settings.define(SETTING_DESCRIPTORS);
}
export type HonchoSettings = ReturnType<typeof defineSettings>;
export type HonchoSettingValues = Awaited<ReturnType<HonchoSettings["get"]>>;

/**
 * A synchronous view of the values, kept current by onChange; callbacks that
 * cannot await (configure, provider env) read it.
 *
 * Defaults at load: bb has no synchronous settings read, only the load-safe
 * `get()`. server.ts awaits `ready` inside the (async) factory before it
 * registers configure and the env resolvers, so in production nothing reads
 * the view before the first load. Should the read fail, or anything read the
 * view earlier, it serves the descriptor defaults, which are the safe side:
 * codex gets no bb tools (`codexUseBbTools` false) and the hook waits the
 * default budget. A value from onChange is never overwritten by the slower
 * initial read.
 */
export function settingsView(handle: HonchoSettings) {
  let values: Partial<HonchoSettingValues> = {
    codexUseBbTools: SETTING_DESCRIPTORS.codexUseBbTools.default,
    hookBudgetMs: SETTING_DESCRIPTORS.hookBudgetMs.default,
    captureRequiresSwitchover: SETTING_DESCRIPTORS.captureRequiresSwitchover.default,
    backfillMessagesPerMinute: SETTING_DESCRIPTORS.backfillMessagesPerMinute.default,
  };
  let changed = false;
  handle.onChange(next => { changed = true; values = next; });
  const ready: Promise<void> = handle.get().then(next => { if (!changed) values = next; }, () => undefined);
  const recall: RecallSettings = {
    codexUseBbTools: () => values.codexUseBbTools === true,
    hookBudgetMs: () => clampHookBudget(values.hookBudgetMs),
  };
  return {
    ready,
    recall,
    hookBudgetMs: recall.hookBudgetMs,
    capture: async () => ({ captureRequiresSwitchover: (await handle.get().catch(() => values)).captureRequiresSwitchover !== false }),
    /** The `serverSsh` setting, trimmed; "" when no server is managed. */
    serverSsh: async () => {
      const value = (await handle.get().catch(() => values)).serverSsh;
      return typeof value === "string" ? value.trim() : "";
    },
    backfillMessagesPerMinute: async () => {
      const rate = (await handle.get().catch(() => values)).backfillMessagesPerMinute;
      return typeof rate === "number" && Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_BACKFILL_RATE;
    },
  };
}
export type SettingsView = ReturnType<typeof settingsView>;
