export const RECENTS_KEY_PREFIX = 'magnet.quickSwitcher.recent.';

export const RECENTS_LIMIT = 20;

export function loadRecents(scope: string): string[] {
  try {
    const parsed: unknown = JSON.parse(
      window.localStorage.getItem(`${RECENTS_KEY_PREFIX}${scope}`) ?? '[]',
    );
    if (!Array.isArray(parsed)) return [];
    const ids = parsed.filter((item): item is string => typeof item === 'string');
    return [...new Set(ids)].slice(0, RECENTS_LIMIT);
  } catch {
    return [];
  }
}

export function saveRecents(scope: string, ids: string[]): void {
  try {
    window.localStorage.setItem(`${RECENTS_KEY_PREFIX}${scope}`, JSON.stringify(ids));
  } catch {}
}

export function withRecent(ids: string[], id: string): string[] {
  return [id, ...ids.filter((existing) => existing !== id)].slice(0, RECENTS_LIMIT);
}
