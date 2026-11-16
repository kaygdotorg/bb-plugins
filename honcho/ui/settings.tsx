// Placeholder until the Settings slice lands (it replaces this file). Renders the old tabs stacked,
// or only the ones for `section` (the part of the subPath after "settings/").
import type { ComponentType } from "react";
import { ConnectionTab } from "./connection";
import { KeysTab } from "./keys";
import { PeersTab } from "./peers";
import { PrivacyTab } from "./privacy";

const SECTIONS: Record<string, ComponentType[]> = {
  server: [ConnectionTab, KeysTab],
  assistants: [PeersTab],
  privacy: [PrivacyTab],
  import: [ConnectionTab],
};

export function SettingsTab({ section }: { section?: string | null }) {
  const parts = (section && SECTIONS[section]) || [PrivacyTab, PeersTab, ConnectionTab, KeysTab];
  return <div className="space-y-6">{parts.map((Part, i) => <Part key={i} />)}</div>;
}
