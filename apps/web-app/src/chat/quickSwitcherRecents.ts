/** Prefix of the localStorage keys: `magnet.quickSwitcher.recent.<scope>`. */
export const RECENTS_KEY_PREFIX = 'magnet.quickSwitcher.recent.';

/** How many recent ids are kept. */
export const RECENTS_LIMIT = 20;

/**
 * Reads the stored recents; tolerates missing, corrupt, non-array or unavailable storage.
 * @param scope - who the list belongs to (the username).
 * @returns the recent ids, most recent first.
 */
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

/**
 * Stores the recents; storage failures (quota, private mode) are ignored.
 * @param scope - who the list belongs to.
 * @param ids - the ids to persist.
 */
export function saveRecents(scope: string, ids: string[]): void {
  try {
    window.localStorage.setItem(`${RECENTS_KEY_PREFIX}${scope}`, JSON.stringify(ids));
  } catch {
    // The list stays in memory for this session.
  }
}

/**
 * Moves an id to the front, keeping ids unique and the list capped.
 * @param ids - current recents.
 * @param id - the id just used.
 * @returns the new recents.
 */
export function withRecent(ids: string[], id: string): string[] {
  return [id, ...ids.filter((existing) => existing !== id)].slice(0, RECENTS_LIMIT);
}
