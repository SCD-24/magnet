import type { ServerResponse } from 'node:http';
import { ResumeRoomPauseParams } from '@magnet/api-contract';
import type { ResumeRoomPauseResult } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { ulid } from 'ulid';
import { HTTP_NOT_FOUND, HTTP_OK, fail, invalidBody, roomNotFound, send } from './rooms-http.js';
import type { Outcome } from './rooms-http.js';

/** Path of a room pause resume; capture 1 is the room id, capture 2 the correlation id. */
export const ROOM_PAUSE_RESUME_PATH = /^\/v1\/rooms\/([^/]+)\/pauses\/([^/]+)\/resume$/;

/** Dependencies of the room pause endpoint. */
export interface RoomPausesDeps {
  pool: pg.Pool;
}

const ROOM_SQL = 'SELECT 1 FROM runtime.room WHERE id = $1 AND user_id = $2';
const HELD_SQL = `SELECT payload->'heldAgentIds' AS held, payload->>'recipientAgentId' AS recipient
  FROM event_log.event
  WHERE type = 'agent.message.dropped' AND payload->>'reason' = 'hop_limit'
    AND payload->>'threadId' = $1 AND payload->>'correlationId' = $2 AND user_id = $3
  ORDER BY id`;
const MEMBERS_SQL = 'SELECT agent_id FROM runtime.room_member WHERE room_id = $1';
const INSERT_SQL = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, NULL, NULL, 'room.pause_resumed', $2, now(), $3, 'platform-api', 'user')
  ON CONFLICT DO NOTHING`;

interface HeldRow {
  held: unknown;
  recipient: string | null;
}

/**
 * Whether a request is the room pause resume route.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isRoomPauseRoute(method: string | undefined, path: string): boolean {
  return method === 'POST' && ROOM_PAUSE_RESUME_PATH.test(path);
}

/** The agents a pause held: the union of every drop row's heldAgentIds and recipient. */
function heldAgents(rows: HeldRow[]): string[] {
  const ids = rows.flatMap(({ held, recipient }) => [
    ...(recipient === null ? [] : [recipient]),
    ...(Array.isArray(held) ? held.filter((a): a is string => typeof a === 'string') : []),
  ]);
  return [...new Set(ids)];
}

/**
 * Record the resume as the event-insert role (the grant lives on `platform_api_room_events`, which
 * nothing inherits); false when this pause was already resumed. `SET LOCAL` ends with the
 * transaction, so this must be the last statement.
 */
async function recordResume(
  c: pg.PoolClient,
  userId: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  await c.query('SET LOCAL ROLE platform_api_room_events');
  const r = await c.query(INSERT_SQL, [ulid(), JSON.stringify(payload), userId]);
  return r.rowCount !== 0;
}

/** Split the held agents into those still in the room and those who left. */
async function splitByMembership(c: pg.PoolClient, roomId: string, held: string[]) {
  const rows = (await c.query<{ agent_id: string }>(MEMBERS_SQL, [roomId])).rows;
  const members = new Set(rows.map((m) => m.agent_id));
  return {
    resumedAgentIds: held.filter((a) => members.has(a)),
    skippedAgentIds: held.filter((a) => !members.has(a)),
  };
}

async function resume(
  c: pg.PoolClient,
  userId: string,
  { roomId, correlationId }: ResumeRoomPauseParams,
): Promise<Outcome> {
  if ((await c.query(ROOM_SQL, [roomId, userId])).rowCount === 0) return roomNotFound();
  const drops = await c.query<HeldRow>(HELD_SQL, [roomId, correlationId, userId]);
  if (drops.rows.length === 0) return fail(HTTP_NOT_FOUND, 'not_found', 'pause not found');
  const split = await splitByMembership(c, roomId, heldAgents(drops.rows));
  const payload = { roomId, threadId: roomId, correlationId, ...split };
  const body: ResumeRoomPauseResult = (await recordResume(c, userId, payload))
    ? { ...split, alreadyResumed: false }
    : { resumedAgentIds: [], skippedAgentIds: [], alreadyResumed: true };
  return { status: HTTP_OK, body };
}

/**
 * Handle POST /v1/rooms/:roomId/pauses/:correlationId/resume: record, once, that the user chose
 * to continue a room paused at the hop limit. Another user's room or an unknown pause is a 404.
 * @param deps - database pool.
 * @param userId - authenticated caller.
 * @param path - request path.
 * @param res - response.
 */
export async function handleRoomPause(
  deps: RoomPausesDeps,
  userId: string,
  path: string,
  res: ServerResponse,
): Promise<void> {
  const [, roomId, correlationId] = ROOM_PAUSE_RESUME_PATH.exec(path) ?? [];
  const parsed = ResumeRoomPauseParams.safeParse({ roomId, correlationId });
  if (!parsed.success) return send(res, invalidBody(parsed.error));
  send(res, await withUserContext(deps.pool, userId, (c) => resume(c, userId, parsed.data)));
}
