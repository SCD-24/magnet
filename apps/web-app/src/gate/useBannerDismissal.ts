import { useCallback, useEffect, useState } from 'react';

/** Prefix of every stored dismissal: `<prefix>account` and `<prefix>agent:<agentId>`. */
export const DISMISSAL_KEY_PREFIX = 'gate.skipAllBanner.dismissed.';
const DISMISSED = '1';

/** The storage key of the account-wide banner. */
export const ACCOUNT_DISMISSAL_KEY = `${DISMISSAL_KEY_PREFIX}account`;

/** The storage key of one agent's banner. */
export function agentDismissalKey(agentId: string): string {
  return `${DISMISSAL_KEY_PREFIX}agent:${agentId}`;
}

function readDismissed(key: string | null): boolean {
  if (!key) return false;
  try {
    return localStorage.getItem(key) === DISMISSED;
  } catch {
    return false;
  }
}

function writeDismissed(key: string | null): void {
  if (!key) return;
  try {
    localStorage.setItem(key, DISMISSED);
  } catch {
    // Storage is unavailable: the dismissal lasts for this mount only.
  }
}

function clearDismissed(key: string | null): void {
  if (!key) return;
  try {
    localStorage.removeItem(key);
  } catch {
    // Nothing stored that could be removed.
  }
}

/**
 * Remembers, per viewer in localStorage, that a skip-all banner was dismissed, and forgets it when
 * the switch is seen off so the banner returns when the switch is turned on again.
 * @param key - the storage key; null when there is no banner to remember (no agent).
 * @param switchSeenOff - true only for a loaded status that says the matching switch is off; never
 * true before the first read or after a failed one, or every page load would wipe the dismissal.
 * @returns whether the banner is dismissed, and the function that dismisses it.
 */
export function useBannerDismissal(
  key: string | null,
  switchSeenOff: boolean,
): [boolean, () => void] {
  const [dismissed, setDismissed] = useState(() => readDismissed(key));
  useEffect(() => setDismissed(readDismissed(key)), [key]);
  useEffect(() => {
    if (!switchSeenOff) return;
    clearDismissed(key);
    setDismissed(false);
  }, [key, switchSeenOff]);
  const dismiss = useCallback(() => {
    writeDismissed(key);
    setDismissed(true);
  }, [key]);
  return [dismissed, dismiss];
}
