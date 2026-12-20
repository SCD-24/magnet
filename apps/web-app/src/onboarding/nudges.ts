import { useEffect, useState } from 'react';

export type NudgeKind = 'teammate' | 'room';

export const NUDGE_KEY_PREFIX = 'magnet.nudge.';

export const FIRST_ROOM_HINT = 'Put your agents in one room so they can work together.';

const DISMISSED_EVENT = 'magnet:nudge-dismissed';

const DISMISSED = 'dismissed';

export function nudgeKey(kind: NudgeKind, scope: string): string {
  return `${NUDGE_KEY_PREFIX}${kind}.${scope}`;
}

export function isNudgeDismissed(kind: NudgeKind, scope: string): boolean {
  try {
    return window.localStorage.getItem(nudgeKey(kind, scope)) === DISMISSED;
  } catch {
    return false;
  }
}

export function dismissNudge(kind: NudgeKind, scope: string): void {
  try {
    window.localStorage.setItem(nudgeKey(kind, scope), DISMISSED);
  } catch {}
  window.dispatchEvent(new Event(DISMISSED_EVENT));
}

export function useNudgeDismissal(kind: NudgeKind, scope: string) {
  const [dismissed, setDismissed] = useState(() => isNudgeDismissed(kind, scope));
  useEffect(() => {
    const sync = (): void => setDismissed((was) => was || isNudgeDismissed(kind, scope));
    window.addEventListener(DISMISSED_EVENT, sync);
    return () => window.removeEventListener(DISMISSED_EVENT, sync);
  }, [kind, scope]);
  const dismiss = (): void => {
    setDismissed(true);
    dismissNudge(kind, scope);
  };
  return { dismissed, dismiss };
}
