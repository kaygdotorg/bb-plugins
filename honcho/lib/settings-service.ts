// Memory › Settings: every bb setting with where its value comes from, and writes through the
// one settings handle. Secrets are never returned, only whether one is set and from where.
import { experimental_PluginRpcRefusal, type PluginSettingDescriptor } from "@get-bb/plugin-sdk";
import type { SettingSource, SettingValue, SettingView } from "./contract.js";
import { CONNECTION_DEFAULTS, defaultConfigPath, readFileConnection, type ConfigResult, type ConnectionConfig } from "./config.js";
import { validTarget } from "./server/ssh.js";
import { PLAIN_SETTING_DESCRIPTORS, type HonchoSettings, type SettingKey } from "./settings.js";

export const SETTING_KEYS = Object.keys(PLAIN_SETTING_DESCRIPTORS) as SettingKey[];
const CONNECTION_FIELDS = ["baseUrl", "workspace", "peerName", "apiKey"] as const satisfies ReadonlyArray<keyof ConnectionConfig & SettingKey>;
type ConnectionField = typeof CONNECTION_FIELDS[number];
const isConnection = (key: SettingKey): key is ConnectionField => (CONNECTION_FIELDS as readonly string[]).includes(key);
const ID = /^[a-zA-Z0-9_-]{1,200}$/;

const refuse = (message: string): never => { throw new experimental_PluginRpcRefusal({ code: "invalid", message }); };
const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;

export interface SettingsServiceOptions {
  settings: HonchoSettings;
  /** The effective connection (file plus bb overrides). May throw for an invalid address. */
  config(): Promise<ConfigResult>;
  isCloud(): Promise<boolean>;
  /** Tests and saves a key (null drops the bb key). Keys never go through a plain write. */
  replaceKey(apiKey: string | null): Promise<unknown>;
  configPath?: string;
}

export function createSettingsService(options: SettingsServiceOptions) {
  const { settings } = options;
  const path = options.configPath ?? defaultConfigPath();

  async function list(): Promise<SettingView[]> {
    const [stored, file, effective, cloud] = await Promise.all([
      settings.get(),
      readFileConnection(path).catch((): Partial<ConnectionConfig> => ({})),
      options.config().then(r => r.config, () => null),
      options.isCloud().catch(() => null),
    ]);
    return SETTING_KEYS.map((key): SettingView => {
      const d: PluginSettingDescriptor = PLAIN_SETTING_DESCRIPTORS[key];
      const base = {
        key, label: d.label, description: d.description ?? "", type: d.type as SettingView["type"],
        ...(d.type === "select" ? { options: d.options.map(value => ({ value, label: d.experimental_optionLabels?.[value] ?? value })) } : {}),
      };
      const own = (stored as Record<string, SettingValue | undefined>)[key];
      if (isConnection(key)) {
        const override = text(own);
        const fromFile = file[key];
        const source: SettingSource = override !== undefined ? "bb" : fromFile !== undefined ? "config-file" : "default";
        if (key === "apiKey") return { ...base, value: null, source, secret: true, isSet: !!(override ?? effective?.apiKey ?? fromFile) };
        return { ...base, value: effective?.[key] ?? override ?? fromFile ?? CONNECTION_DEFAULTS[key], source, fileValue: fromFile ?? null, defaultValue: CONNECTION_DEFAULTS[key] };
      }
      if (key === "preset") {
        const chosen = text(own);
        return { ...base, value: chosen ?? (cloud === null ? null : cloud ? "cloud" : "self-hosted"), source: chosen ? "bb" : "default", defaultValue: null };
      }
      // bb reports effective values only, so a stored value equal to the default reads as the default.
      const fallback = "default" in d ? d.default ?? null : null;
      const value = own ?? fallback;
      return { ...base, value, source: own !== undefined && own !== fallback ? "bb" : "default", defaultValue: fallback };
    });
  }

  function check(key: SettingKey, value: SettingValue): SettingValue {
    const d: PluginSettingDescriptor = PLAIN_SETTING_DESCRIPTORS[key];
    const kind = d.type === "select" ? "string" : d.type;
    if (typeof value !== kind) return refuse(`${d.label} takes a ${kind === "string" ? "text" : kind} value.`);
    if (typeof value === "string") {
      value = value.trim();
      if (d.type === "select" && !d.options.includes(value)) return refuse(`${d.label}: choose one of ${d.options.join(", ")}.`);
      if (key === "baseUrl") {
        try {
          const url = new URL(value);
          if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
        } catch { return refuse("Server address must start with http:// or https:// and hold no password."); }
        value = value.replace(/\/+$/, "");
      }
      if ((key === "workspace" || key === "peerName") && !ID.test(value)) return refuse(`${d.label} uses letters, digits, - and _.`);
      if (key === "serverSsh" && !validTarget(value)) return refuse("Server login is user@host, a host name from your SSH config, or local.");
    }
    if (typeof value === "number" && !Number.isFinite(value)) return refuse(`${d.label} must be a number.`);
    return value;
  }

  async function write(values: Record<string, SettingValue | null>) {
    try { await settings.experimental_set(values as never); }
    catch { refuse("That value was not saved. Check the allowed range."); }
  }

  return {
    list,
    async set(key: SettingKey, raw: SettingValue): Promise<SettingView[]> {
      if (!SETTING_KEYS.includes(key)) return refuse("Unknown setting.");
      // An empty text field means "inherit", the same as a reset.
      if (typeof raw === "string" && !raw.trim() && PLAIN_SETTING_DESCRIPTORS[key].type !== "boolean") return this.reset(key);
      const value = check(key, raw);
      if (key === "apiKey") await options.replaceKey(value as string);
      else await write({ [key]: value });
      return list();
    },
    async reset(key: SettingKey): Promise<SettingView[]> {
      if (!SETTING_KEYS.includes(key)) return refuse("Unknown setting.");
      if (key === "apiKey") await options.replaceKey(null);
      else await write({ [key]: null });
      return list();
    },
  };
}
export type SettingsService = ReturnType<typeof createSettingsService>;
