import { useState } from 'react';

/** Which one-time suggestion: the teammate card in a 1:1 chat, or the rail hint to make a first room. */
export type NudgeKind = 'teammate' | 'room';

/** Prefix of the localStorage keys: `magnet.nudge.<kind>.<scope>`. */
export const NUDGE_KEY_PREFIX = 'magnet.nudge.';

/** The one stored value. A suggestion that ends on a fact the app knows (a second agent, a first room) needs no other flag. */
const DISMISSED = 'dismissed';

/**
 * Storage key of one suggestion.
 * @param kind - which suggestion.
 * @param scope - who it belongs to (the username, as in `chat/railPrefs.ts`).
 * @returns the localStorage key.
 */
export function nudgeKey(kind: NudgeKind, scope: string): string {
  return `${NUDGE_KEY_PREFIX}${kind}.${scope}`;
}

/**
 * Whether the user turned a suggestion off. Anything but the stored `dismissed`, and unavailable
 * storage, reads as not dismissed.
 * @param kind - which suggestion.
 * @param scope - who it belongs to.
 * @returns true once dismissed.
 */
export function isNudgeDismissed(kind: NudgeKind, scope: string): boolean {
  try {
    return window.localStorage.getItem(nudgeKey(kind, scope)) === DISMISSED;
  } catch {
    return false;
  }
}

/**
 * Remembers that the user turned a suggestion off; storage failures (quota, private mode) are ignored.
 * @param kind - which suggestion.
 * @param scope - who it belongs to.
 */
export function dismissNudge(kind: NudgeKind, scope: string): void {
  try {
    window.localStorage.setItem(nudgeKey(kind, scope), DISMISSED);
  } catch {
    // The flag lives in component state for this session; it may come back after a reload.
  }
}

/**
 * The dismissed flag of a suggestion, read once. After `dismiss` it stays true for the life of the
 * caller even when storage is unavailable.
 * @param kind - which suggestion.
 * @param scope - who it belongs to.
 * @returns whether it is dismissed, and how to dismiss it.
 */
export function useNudgeDismissal(kind: NudgeKind, scope: string) {
  const [dismissed, setDismissed] = useState(() => isNudgeDismissed(kind, scope));
  const dismiss = (): void => {
    dismissNudge(kind, scope);
    setDismissed(true);
  };
  return { dismissed, dismiss };
}
