import { useEffect } from 'react';
import type { Agent } from '../api';

/**
 * An agent opened from the New agent modal (Show it, Restore) is back in the sidebar.
 * @param opened - the open-agent request, if any.
 * @param unhide - shows a hidden agent in the rail again.
 */
export function useUnhideOpened(
  opened: { id: string; nonce: number } | undefined,
  unhide: (id: string) => void,
): void {
  useEffect(() => {
    if (opened) unhide(opened.id);
  }, [opened, unhide]);
}

/**
 * An archived agent loses its hidden flag, so Unarchive brings it back into the main list.
 * @param archived - the archived agents.
 * @param hiddenIds - ids hidden from the sidebar.
 * @param unhide - shows a hidden agent in the rail again.
 */
export function usePruneArchivedHidden(
  archived: Agent[] | undefined,
  hiddenIds: ReadonlySet<string>,
  unhide: (id: string) => void,
): void {
  useEffect(() => {
    archived?.forEach((a) => {
      if (hiddenIds.has(a.id)) unhide(a.id);
    });
  }, [archived, hiddenIds, unhide]);
}
