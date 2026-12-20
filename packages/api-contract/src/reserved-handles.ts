export const BROADCAST_HANDLES = ['here', 'everyone', 'all'] as const;
export type BroadcastHandle = (typeof BROADCAST_HANDLES)[number];

export const RESERVED_HANDLES = BROADCAST_HANDLES.map((handle) => `@${handle}` as const);

const BROADCAST_SET: ReadonlySet<string> = new Set<string>(BROADCAST_HANDLES);

export function isReservedHandle(handle: string): boolean {
  const bare = (handle.startsWith('@') ? handle.slice(1) : handle).toLowerCase();
  return BROADCAST_SET.has(bare);
}
