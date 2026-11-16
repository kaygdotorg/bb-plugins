import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { ConclusionsTab } from "./conclusions";
import { GroupsTab } from "./groups";
import { HomeTab } from "./home";
import { SettingsTab } from "./settings";
import { cx } from "./primitives";
import { MEMORY_PATH } from "./thread";

/** Each tab gets the subPath after its id ("settings/server" -> "server"), or null. */
export interface TabProps { section?: string | null }

export const TABS = [
  { id: "home", label: "Home", component: HomeTab },
  { id: "memories", label: "Memories", component: ConclusionsTab },
  { id: "groups", label: "Groups", component: GroupsTab },
  { id: "settings", label: "Settings", component: SettingsTab },
] as const satisfies ReadonlyArray<{ id: string; label: string; component: React.ComponentType<TabProps> }>;

export type TabId = (typeof TABS)[number]["id"];

/** Old tab ids (before Q55) still land somewhere sensible: links in chats and history keep working. */
const LEGACY: Record<string, { tab: TabId; section: string | null }> = {
  activity: { tab: "home", section: "activity" },
  conclusions: { tab: "memories", section: null },
  peers: { tab: "settings", section: "assistants" },
  privacy: { tab: "settings", section: "privacy" },
  connection: { tab: "settings", section: "server" },
  keys: { tab: "settings", section: "server" },
};

export function resolveRoute(subPath: string): { tab: TabId; section: string | null } {
  const [head = "", ...rest] = subPath.split("/").map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
  const legacy = LEGACY[head];
  if (legacy) return legacy;
  const tab = TABS.find((t) => t.id === head)?.id ?? "home";
  const section = tab === head ? rest.filter(Boolean).join("/") || null : null;
  return { tab, section };
}

export function MemoryPage({ subPath }: PluginNavPanelProps) {
  const nav = useBbNavigate();
  const route = resolveRoute(subPath);
  const current = TABS.find((t) => t.id === route.tab)!;
  const Body = current.component as React.ComponentType<TabProps>;
  return (
    <div className="h-full overflow-y-auto p-4 md:p-5">
      <div className="mx-auto w-full max-w-3xl space-y-4">
        <nav role="tablist" aria-label="Memory" className="flex flex-wrap gap-1 border-b border-border">
          {TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={tab.id === current.id}
              onClick={() => nav.toPluginPanel(MEMORY_PATH, { subPath: tab.id === "home" ? "" : tab.id })}
              className={cx(
                "-mb-px border-b-2 px-2.5 pb-1.5 text-sm leading-5 transition-colors",
                tab.id === current.id ? "border-foreground font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {tab.label}
            </button>
          ))}
        </nav>
        <div role="tabpanel" aria-label={current.label}><Body key={`${current.id}/${route.section ?? ""}`} section={route.section} /></div>
      </div>
    </div>
  );
}
