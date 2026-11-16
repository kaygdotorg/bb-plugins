import type { ExperimentalBadge } from "@get-bb/plugin-sdk/app";
import { badgeFor } from "./status";
import { useMemoryStatus } from "./use-status";

/**
 * A dot on the Memory sidebar entry, only when something needs you: the login is rejected, the
 * server is unreachable, saving has been stuck 10+ minutes, or the tripwire fired. Retries never
 * flash it. It shares Home's and the title bar's status store, and never throws.
 */
export function useMemoryBadge(): ExperimentalBadge | null {
  const { status } = useMemoryStatus();
  try { return badgeFor(status); } catch { return null; }
}
