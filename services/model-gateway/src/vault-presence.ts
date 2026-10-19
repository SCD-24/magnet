/** How long a credential-handle presence lookup is cached (invalidated on put/delete). */
export const PRESENCE_CACHE_TTL_MS = 30_000;

/** Shape of the KV v2 metadata response fields used for a presence check. */
export interface KvMeta {
  data?: {
    current_version?: unknown;
    versions?: Record<string, { deletion_time?: unknown; destroyed?: unknown } | undefined>;
  };
}

/**
 * True when the metadata's current version exists, is not destroyed and is not deleted.
 * @param meta - KV v2 metadata response body.
 * @param nowMs - current time in epoch ms (a scheduled future deletion is still live).
 */
export function isLive(meta: KvMeta | null | undefined, nowMs: number): boolean {
  const current = meta?.data?.current_version;
  if (typeof current !== 'number' || current < 1) return false;
  const v = meta?.data?.versions?.[String(current)];
  if (v === undefined || v === null || v.destroyed === true) return false;
  const deleted = v.deletion_time;
  if (typeof deleted !== 'string' || deleted === '') return true;
  const at = Date.parse(deleted);
  return Number.isFinite(at) && at > nowMs;
}

/** Bounded TTL cache of handle presence; the oldest entry is evicted beyond `max`. */
export function createPresenceCache(now: () => number, max: number) {
  const map = new Map<string, { present: boolean; expires: number }>();
  const read = (key: string): boolean | undefined => {
    const hit = map.get(key);
    return hit !== undefined && hit.expires > now() ? hit.present : undefined;
  };
  const write = (key: string, present: boolean): void => {
    map.delete(key);
    const oldest = map.keys().next();
    if (map.size >= max && oldest.done !== true) map.delete(oldest.value);
    map.set(key, { present, expires: now() + PRESENCE_CACHE_TTL_MS });
  };
  return {
    drop: (key: string): boolean => map.delete(key),
    /** Serve a cached answer, else fetch; the result is cached only if `gen` did not change meanwhile. */
    async load(key: string, gen: () => number, fetchPresent: () => Promise<boolean>) {
      const hit = read(key);
      if (hit !== undefined) return hit;
      const before = gen();
      const present = await fetchPresent();
      if (gen() === before) write(key, present);
      return present;
    },
  };
}
