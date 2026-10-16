/** Which per-user id list of the rail is stored. */
export type RailIdKind = 'hidden' | 'unread';

/** Prefix of the localStorage keys: `magnet.rail.<kind>.<scope>`. */
export const RAIL_KEY_PREFIX = 'magnet.rail.';

/**
 * Storage key of one id list.
 * @param kind - hidden or unread.
 * @param scope - who the list belongs to (the username).
 * @returns the localStorage key.
 */
export function railKey(kind: RailIdKind, scope: string): string {
  return `${RAIL_KEY_PREFIX}${kind}.${scope}`;
}

/**
 * Reads a stored id list; tolerates missing, corrupt, non-array or unavailable storage.
 * @param kind - hidden or unread.
 * @param scope - who the list belongs to.
 * @returns the stored ids, or an empty list.
 */
export function loadIds(kind: RailIdKind, scope: string): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(railKey(kind, scope)) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

/**
 * Stores an id list; storage failures (quota, private mode) are ignored.
 * @param kind - hidden or unread.
 * @param scope - who the list belongs to.
 * @param ids - the ids to persist.
 */
export function saveIds(kind: RailIdKind, scope: string, ids: string[]): void {
  try {
    window.localStorage.setItem(railKey(kind, scope), JSON.stringify(ids));
  } catch {
    // The list stays in memory for this session.
  }
}
