import { aliveStatusSchema } from '@magnet/runtime-contracts';
import type { AliveStatus } from '@magnet/runtime-contracts';

export const ALIVE_CHANNEL = 'task_alive';
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export interface AliveNotice {
  userId: string;
  taskId: string;
  queued?: true;
  status?: AliveStatus;
}

export function parseAlive(payload: string | undefined): AliveNotice | undefined {
  try {
    const n = JSON.parse(payload ?? '') as {
      user_id?: unknown;
      task_id?: unknown;
      queued?: unknown;
      status?: unknown;
    } | null;
    if (typeof n !== 'object' || n === null || Array.isArray(n)) return undefined;
    if (!isUlid(n.user_id) || !isUlid(n.task_id)) return undefined;
    const status = aliveStatusSchema.safeParse(n.status);
    return {
      userId: n.user_id,
      taskId: n.task_id,
      ...(n.queued === true ? { queued: true as const } : {}),
      ...(status.success ? { status: status.data } : {}),
    };
  } catch {
    return undefined;
  }
}

export function sendAlive<S>(
  sockets: Iterable<S> | undefined,
  taskId: string,
  send: (ws: S, frame: unknown) => unknown,
  subAgents = false,
  queued = false,
  status?: AliveStatus,
): void {
  const frame = {
    type: 'alive',
    taskId,
    ...(subAgents ? { subAgents } : {}),
    ...(queued ? { queued } : {}),
    ...(status === undefined ? {} : { status }),
  };
  for (const ws of sockets ?? []) send(ws, frame);
}

export function parseNotice(raw: string | undefined): { id: string; user_id: string } | undefined {
  try {
    const n = JSON.parse(raw ?? '') as { id?: unknown; user_id?: unknown };
    if (typeof n.id !== 'string' || typeof n.user_id !== 'string') return undefined;
    return { id: n.id, user_id: n.user_id };
  } catch {
    return undefined;
  }
}

export function parseAfter(after: unknown): string | undefined {
  if (after === undefined || after === null) return undefined;
  return typeof after === 'string' ? after : '';
}

function isUlid(value: unknown): value is string {
  return typeof value === 'string' && ULID.test(value);
}
