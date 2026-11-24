import { aliveStatusSchema } from '@magnet/runtime-contracts';
import type { AliveStatus } from '@magnet/runtime-contracts';

/** Postgres channel on which the worker announces that a task step is still running. */
export const ALIVE_CHANNEL = 'task_alive';
/** Shape of a ULID as the repo validates it (first char 0-7, Crockford base32). */
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** A parsed `task_alive` notification. */
export interface AliveNotice {
  userId: string;
  taskId: string;
  /** True when the task is queued behind an earlier task of its agent (it runs no step yet). */
  queued?: true;
  /** Live retry / slow-provider status of the task's step; absent when the ping carries none or it is invalid. */
  status?: AliveStatus;
}

/**
 * Parse a `task_alive` payload; the sender is untrusted, so anything malformed is rejected.
 * @param payload - the raw notification payload.
 * @returns the user and task ids, or undefined when the payload is not a valid notice.
 */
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

/**
 * Send an alive frame for a task to each socket of its user through `send`, which owns the
 * open check and the slow-consumer guard.
 * @param sockets - the user's sockets, or undefined when the user has none.
 * @param taskId - the task whose step is still running.
 * @param send - delivers one frame to one socket.
 * @param subAgents - true when the frame repeats a sub-agent's liveness for a task waiting on
 *   it; the frame then says so, which is how a chat learns that the task has sub-agents to list.
 * @param queued - true when the task is queued behind an earlier task; the frame then says so, which
 *   is how a chat shows it as queued instead of working.
 */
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

/**
 * Parse a stream notice payload; the id and user id must both be strings.
 * @param raw - the raw notification payload.
 * @returns the event id and user id, or undefined when the payload is malformed.
 */
export function parseNotice(raw: string | undefined): { id: string; user_id: string } | undefined {
  try {
    const n = JSON.parse(raw ?? '') as { id?: unknown; user_id?: unknown };
    if (typeof n.id !== 'string' || typeof n.user_id !== 'string') return undefined;
    return { id: n.id, user_id: n.user_id };
  } catch {
    return undefined;
  }
}

/**
 * Normalise a client-supplied resume cursor.
 * @param after - the raw `after` value sent by the client.
 * @returns the cursor, undefined when absent, or '' (never replayable) for a non-string.
 */
export function parseAfter(after: unknown): string | undefined {
  if (after === undefined || after === null) return undefined;
  return typeof after === 'string' ? after : '';
}

function isUlid(value: unknown): value is string {
  return typeof value === 'string' && ULID.test(value);
}
