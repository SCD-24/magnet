import { useCallback, useEffect, useState } from 'react';

export const DISMISSAL_KEY_PREFIX = 'gate.skipAllBanner.dismissed.';
const DISMISSED = '1';

export const ACCOUNT_DISMISSAL_KEY = `${DISMISSAL_KEY_PREFIX}account`;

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
  } catch {}
}

function clearDismissed(key: string | null): void {
  if (!key) return;
  try {
    localStorage.removeItem(key);
  } catch {}
}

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
