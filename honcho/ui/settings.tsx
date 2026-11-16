// Memory › Settings: the one settings home (Q56). Every setting bb's plugin settings page has,
// plus the page's own controls, in five sections. Each value shows where it comes from and has a
// reset. Sections have ids, so a `settings/<section>` subPath scrolls to (and opens) one.
import { useEffect, useRef, useState } from "react";
import type { SettingKey, SettingSource, SettingView } from "../lib/contract";
import { useAction, useMemoryRpc, useRemote } from "./data";
import { AssistantSetup, ImportPastChats, ServerHealth } from "./connection";
import { KeyControls } from "./keys";
import { AssistantNames } from "./peers";
import { PrivacySection } from "./privacy";
import { YourServer } from "./server";
import { Badge, Button, Card, Loading, Offline, Switch, cx, inputClass } from "./primitives";

export const SETTINGS_SECTIONS = [
  { id: "server", title: "Server and key" },
  { id: "assistants", title: "Assistants" },
  { id: "privacy", title: "Privacy" },
  { id: "import", title: "Import" },
  { id: "advanced", title: "Advanced" },
] as const;
export type SettingsSectionId = typeof SETTINGS_SECTIONS[number]["id"];

const SERVER_KEYS: SettingKey[] = ["preset", "baseUrl", "workspace", "peerName", "serverSsh"];
const ADVANCED_KEYS: SettingKey[] = ["codexUseBbTools", "hookBudgetMs", "captureRequiresSwitchover", "backfillMessagesPerMinute"];

/** The DOM id of a section, e.g. "memory-settings-privacy". */
export const sectionDomId = (id: SettingsSectionId) => `memory-settings-${id}`;

/** The section a nav subPath points at: "settings/privacy" -> "privacy". Unknown or missing -> null. */
export function sectionFromSubPath(subPath: string | undefined): SettingsSectionId | null {
  const [tab, section] = (subPath ?? "").split("/").map((part) => decodeURIComponent(part));
  if (tab !== "settings" || !section) return null;
  return SETTINGS_SECTIONS.find((s) => s.id === section)?.id ?? null;
}

const SOURCE_WORDS: Record<SettingSource, { label: string; hint: string }> = {
  "config-file": { label: "From ~/.honcho/config.json", hint: "Set in your Honcho settings file. Changing it here saves a bb setting that wins over the file." },
  bb: { label: "Changed in bb", hint: "Saved in bb. Reset to use the file or the default again." },
  default: { label: "Default", hint: "Neither bb nor ~/.honcho/config.json sets this." },
};

export function SourceChip({ source }: { source: SettingSource }) {
  return <Badge tone={source === "bb" ? "warn" : "neutral"} title={SOURCE_WORDS[source].hint}>{SOURCE_WORDS[source].label}</Badge>;
}

type Save = (key: SettingKey, value: string | number | boolean) => Promise<void>;
type Reset = (key: SettingKey) => Promise<void>;

/** One setting: its label, plain description, an input that saves on demand, the source chip and reset. */
function SettingRow({ setting, save, reset, busy }: { setting: SettingView; save: Save; reset: Reset; busy: boolean }) {
  const shown = setting.value === null ? "" : String(setting.value);
  const [draft, setDraft] = useState(shown);
  // Follow the stored value until the person starts typing a different one.
  const last = useRef(shown);
  useEffect(() => { setDraft((d) => (d === last.current ? shown : d)); last.current = shown; }, [shown]);
  const id = `memory-setting-${setting.key}`;
  const dirty = draft.trim() !== shown;
  const submit = () => {
    if (setting.type === "number") { const n = Number(draft); void save(setting.key, Number.isFinite(n) && draft.trim() !== "" ? n : NaN); }
    else void save(setting.key, draft);
  };
  const resetButton = setting.source === "bb"
    ? <Button variant="ghost" className="h-6 px-1.5" disabled={busy} aria-label={`Reset ${setting.label}`} onClick={() => void reset(setting.key)}>Reset</Button>
    : null;
  const fileNote = setting.source === "bb" && setting.fileValue
    ? <span className="block text-xs text-muted-foreground">The file says <span className="font-mono">{setting.fileValue}</span>.</span>
    : null;

  if (setting.type === "boolean") {
    return (
      <div className="space-y-1 px-3 py-2.5">
        <div className="flex items-start gap-2">
          <span className="min-w-0 flex-1"><Switch label={setting.label} description={setting.description} checked={setting.value === true} disabled={busy} onChange={(v) => void save(setting.key, v)} /></span>
          <SourceChip source={setting.source} />{resetButton}
        </div>
      </div>
    );
  }
  return (
    <form className="space-y-1 px-3 py-2.5" onSubmit={(e) => { e.preventDefault(); if (dirty) submit(); }}>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={id} className="min-w-0 flex-1 text-sm leading-5">{setting.label}</label>
        <SourceChip source={setting.source} />{resetButton}
      </div>
      <p className="text-xs text-muted-foreground">{setting.description}</p>
      <div className="flex items-center gap-2">
        {setting.type === "select" ? (
          <select id={id} className={inputClass} value={draft} disabled={busy} onChange={(e) => { setDraft(e.target.value); if (e.target.value !== shown) void save(setting.key, e.target.value); }}>
            {setting.value === null ? <option value="">Not set</option> : null}
            {setting.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        ) : (
          <>
            <input id={id} className={cx(inputClass, (setting.key === "baseUrl" || setting.key === "serverSsh") && "font-mono")} type={setting.type === "number" ? "number" : "text"} inputMode={setting.type === "number" ? "numeric" : undefined}
              value={draft} placeholder={setting.defaultValue === null || setting.defaultValue === undefined ? undefined : String(setting.defaultValue)} spellCheck={false} autoComplete="off" disabled={busy}
              onChange={(e) => setDraft(e.target.value)} />
            <Button type="submit" disabled={busy || !dirty}>Save</Button>
          </>
        )}
      </div>
      {fileNote}
    </form>
  );
}

function Rows({ settings, keys, save, reset, busy }: { settings: SettingView[]; keys: SettingKey[]; save: Save; reset: Reset; busy: boolean }) {
  const rows = keys.flatMap((k) => settings.filter((s) => s.key === k));
  return <Card className="divide-y divide-border">{rows.map((s) => <SettingRow key={s.key} setting={s} save={save} reset={reset} busy={busy} />)}</Card>;
}

function Anchor({ id, children, description }: { id: SettingsSectionId; children: React.ReactNode; description?: string }) {
  const title = SETTINGS_SECTIONS.find((s) => s.id === id)!.title;
  return (
    <section id={sectionDomId(id)} aria-label={title} className="scroll-mt-4 space-y-3">
      <header className="space-y-0.5 border-b border-border pb-1.5">
        <h2 className="text-sm font-semibold leading-5">{title}</h2>
        {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
      </header>
      {children}
    </section>
  );
}

/**
 * The Settings tab. Pass `section` (e.g. "privacy") to scroll to one section; "advanced" also opens
 * it. Without `section`, it reads a nav `subPath` of the form "settings/<section>", the same
 * string page.tsx receives from PluginNavPanelProps, so page.tsx can hand either one through.
 */
export function SettingsTab({ section, subPath }: { section?: string | null; subPath?: string } = {}) {
  const target = (SETTINGS_SECTIONS.find((s) => s.id === section)?.id) ?? sectionFromSubPath(subPath);
  const rpc = useMemoryRpc();
  const remote = useRemote("settings.get", {});
  const [fresh, setFresh] = useState<SettingView[] | null>(null);
  useEffect(() => { setFresh(null); }, [remote.data]);
  const { busy, error, run } = useAction();
  const [advancedOpen, setAdvancedOpen] = useState(target === "advanced");
  const settings = fresh ?? remote.data;

  useEffect(() => {
    if (!target) return;
    if (target === "advanced") setAdvancedOpen(true);
    document.getElementById(sectionDomId(target))?.scrollIntoView?.({ block: "start" });
  }, [target, settings === null]);

  const save: Save = (key, value) => run(`set:${key}`, async () => setFresh(await rpc.call("settings.set", { key, value })));
  const reset: Reset = (key) => run(`reset:${key}`, async () => setFresh(await rpc.call("settings.reset", { key })));
  const apiKey = settings?.find((s) => s.key === "apiKey");
  const rows = (keys: SettingKey[]) => settings === null
    ? remote.error ? <Offline message={remote.error} onRetry={() => void remote.refetch()} /> : <Loading what="settings" />
    : <Rows settings={settings} keys={keys} save={save} reset={reset} busy={busy !== null} />;

  return (
    <div className="space-y-8">
      <p className="text-xs text-muted-foreground">Every memory setting lives here, including the ones on bb's plugin settings page. Values come from ~/.honcho/config.json unless you change them in bb.</p>
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      <Anchor id="server" description="Where memory is kept and the key bb signs in with.">
        {rows(SERVER_KEYS)}
        <ServerHealth />
        <YourServer />
        <KeyControls setting={apiKey} source={apiKey ? <SourceChip source={apiKey.source} /> : undefined} />
      </Anchor>
      <Anchor id="assistants" description="Which assistants on this computer use memory, and the name each is saved under.">
        <AssistantSetup />
        <AssistantNames />
      </Anchor>
      <Anchor id="privacy" description="What's paused, what's never saved, and what deleting a chat removes.">
        <PrivacySection />
      </Anchor>
      <Anchor id="import">
        <ImportPastChats />
      </Anchor>
      <section id={sectionDomId("advanced")} aria-label="Advanced" className="scroll-mt-4">
        <details open={advancedOpen} onToggle={(e) => setAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)} className="space-y-3">
          <summary className="cursor-pointer border-b border-border pb-1.5 text-sm font-semibold leading-5">Advanced</summary>
          <div className="pt-3">{rows(ADVANCED_KEYS)}</div>
        </details>
      </section>
    </div>
  );
}
