import { useEffect } from 'react';
import type { Agent } from '../api';

export function useUnhideOpened(
  opened: { id: string; nonce: number } | undefined,
  unhide: (id: string) => void,
): void {
  useEffect(() => {
    if (opened) unhide(opened.id);
  }, [opened, unhide]);
}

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
