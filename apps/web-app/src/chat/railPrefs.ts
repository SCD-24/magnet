export type RailIdKind = 'hidden' | 'unread';

export const RAIL_KEY_PREFIX = 'magnet.rail.';

export function railKey(kind: RailIdKind, scope: string): string {
  return `${RAIL_KEY_PREFIX}${kind}.${scope}`;
}

export function loadIds(kind: RailIdKind, scope: string): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(railKey(kind, scope)) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

export function saveIds(kind: RailIdKind, scope: string, ids: string[]): void {
  try {
    window.localStorage.setItem(railKey(kind, scope), JSON.stringify(ids));
  } catch {}
}
