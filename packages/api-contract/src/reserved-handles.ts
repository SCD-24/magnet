/** Bare room-broadcast tokens. An agent handle equal to one of these would ping the whole room. */
export const BROADCAST_HANDLES = ['here', 'everyone', 'all'] as const;
/** One of {@link BROADCAST_HANDLES}. */
export type BroadcastHandle = (typeof BROADCAST_HANDLES)[number];

/** Registry form of {@link BROADCAST_HANDLES} (`@here`, `@everyone`, `@all`). Agents may not take these. */
export const RESERVED_HANDLES = BROADCAST_HANDLES.map((handle) => `@${handle}` as const);

const BROADCAST_SET: ReadonlySet<string> = new Set<string>(BROADCAST_HANDLES);

/**
 * True when `handle` is a broadcast token, ignoring case and an optional leading `@`.
 * Nothing else is trimmed, so `' here'` and `'@herex'` are not reserved.
 */
export function isReservedHandle(handle: string): boolean {
  const bare = (handle.startsWith('@') ? handle.slice(1) : handle).toLowerCase();
  return BROADCAST_SET.has(bare);
}
