import type { ServerResponse } from 'node:http';
import { ResumeRoomPauseParams } from '@magnet/api-contract';
import type { CreateRoomPauseResult, ResumeRoomPauseResult, RoomPause } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { roomPausedPayloadSchema } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { ulid } from 'ulid';
import {
  HTTP_CONFLICT,
  HTTP_NOT_FOUND,
  HTTP_OK,
  ULID,
  fail,
  invalidBody,
  invalidId,
  roomNotFound,
  send,
} from './rooms-http.js';
import type { Outcome } from './rooms-http.js';

/** Path of a room's pauses (POST pauses the room); capture 1 is the room id. */
export const ROOM_PAUSES_PATH = /^\/v1\/rooms\/([^/]+)\/pauses$/;
/** Path of a room pause resume; capture 1 is the room id, capture 2 the correlation id. */
export const ROOM_PAUSE_RESUME_PATH = /^\/v1\/rooms\/([^/]+)\/pauses\/([^/]+)\/resume$/;

/** Dependencies of the room pause endpoint. */
export interface RoomPausesDeps {
  pool: pg.Pool;
}

const ROOM_SQL = 'SELECT 1 FROM runtime.room WHERE id = $1 AND user_id = $2';
const ROOM_STATE_SQL = 'SELECT archived_at FROM runtime.room WHERE id = $1 AND user_id = $2';
/**
 * The per-room user pause lock, EXCLUSIVE here; agent-runtime takes the matching
 * pg_advisory_xact_lock_shared on the same key inside its task-insert transaction.
 */
const LOCK_SQL = `SELECT pg_advisory_xact_lock(
  hashtextextended('room-pause:' || $1::text || ':' || $2::text, 0))`;
/** The newest room.paused of the room whose correlation has no room.pause_resumed. */
const OPEN_PAUSE_SQL = `SELECT p.id FROM event_log.event p
  WHERE p.type = 'room.paused' AND p.user_id = $1 AND p.payload->>'roomId' = $2
    AND NOT EXISTS (SELECT 1 FROM event_log.event r
      WHERE r.type = 'room.pause_resumed' AND r.user_id = p.user_id
        AND r.payload->>'threadId' = $2 AND r.payload->>'correlationId' = p.id)
  ORDER BY p.id DESC LIMIT 1`;
const USER_PAUSE_SQL = `SELECT 1 FROM event_log.event
  WHERE id = $1 AND type = 'room.paused' AND user_id = $2 AND payload->>'roomId' = $3`;
const WAKE_HELD_SQL = `SELECT DISTINCT payload->>'agentId' AS agent_id FROM event_log.event
  WHERE type = 'room.wake_held' AND user_id = $1 AND payload->>'pauseId' = $2
    AND payload->>'roomId' = $3
  ORDER BY agent_id`;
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
const INSERT_PAUSE_SQL = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, NULL, NULL, 'room.paused', $2, now(), $3, 'platform-api', 'user')`;

interface HeldRow {
  held: unknown;
  recipient: string | null;
}

/**
 * Whether a request is a room pause route (pause, or resume).
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isRoomPauseRoute(method: string | undefined, path: string): boolean {
  return method === 'POST' && (ROOM_PAUSES_PATH.test(path) || ROOM_PAUSE_RESUME_PATH.test(path));
}

/** Take the room's user pause lock (exclusive) until the transaction ends. */
async function lockRoomPause(c: pg.PoolClient, userId: string, roomId: string): Promise<void> {
  await c.query(LOCK_SQL, [userId, roomId]);
}

/**
 * The user pause in force in a room: the newest room.paused with no room.pause_resumed of its
 * correlation id; null when the room is not paused. Runs under the caller's tenant context.
 * @param c - client in the caller's user context.
 * @param userId - room owner.
 * @param roomId - the room.
 */
export async function activePause(
  c: pg.PoolClient,
  userId: string,
  roomId: string,
): Promise<RoomPause | null> {
  const id = (await c.query<{ id: string }>(OPEN_PAUSE_SQL, [userId, roomId])).rows[0]?.id;
  return id === undefined ? null : { id, correlationId: id };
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
 * Append a room event as the event-insert role (the grant lives on `platform_api_room_events`,
 * which nothing inherits); answers the rows inserted. `SET LOCAL` ends with the transaction, so
 * this must be the last statement.
 */
async function appendRoomEvent(c: pg.PoolClient, sql: string, params: unknown[]): Promise<number> {
  await c.query('SET LOCAL ROLE platform_api_room_events');
  return (await c.query(sql, params)).rowCount ?? 0;
}

/** Record the resume; false when this pause was already resumed. */
async function recordResume(
  c: pg.PoolClient,
  userId: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  return (await appendRoomEvent(c, INSERT_SQL, [ulid(), JSON.stringify(payload), userId])) !== 0;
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

/** The agents a user pause held: every room.wake_held of the pause (none is allowed). */
async function userPauseHeld(
  c: pg.PoolClient,
  userId: string,
  { roomId, correlationId }: ResumeRoomPauseParams,
): Promise<string[] | null> {
  if ((await c.query(USER_PAUSE_SQL, [correlationId, userId, roomId])).rowCount === 0) return null;
  await lockRoomPause(c, userId, roomId);
  const rows = await c.query<{ agent_id: string }>(WAKE_HELD_SQL, [userId, correlationId, roomId]);
  return rows.rows.map((r) => r.agent_id);
}

/** The agents a hop_limit (loop-guard) pause held; null when there is no such pause. */
async function hopLimitHeld(
  c: pg.PoolClient,
  userId: string,
  { roomId, correlationId }: ResumeRoomPauseParams,
): Promise<string[] | null> {
  const drops = await c.query<HeldRow>(HELD_SQL, [roomId, correlationId, userId]);
  return drops.rows.length === 0 ? null : heldAgents(drops.rows);
}

async function resume(
  c: pg.PoolClient,
  userId: string,
  params: ResumeRoomPauseParams,
): Promise<Outcome> {
  const { roomId, correlationId } = params;
  if ((await c.query(ROOM_SQL, [roomId, userId])).rowCount === 0) return roomNotFound();
  const held = (await userPauseHeld(c, userId, params)) ?? (await hopLimitHeld(c, userId, params));
  if (held === null) return fail(HTTP_NOT_FOUND, 'not_found', 'pause not found');
  const split = await splitByMembership(c, roomId, held);
  const payload = { roomId, threadId: roomId, correlationId, ...split };
  const body: ResumeRoomPauseResult = (await recordResume(c, userId, payload))
    ? { ...split, alreadyResumed: false }
    : { resumedAgentIds: [], skippedAgentIds: [], alreadyResumed: true };
  return { status: HTTP_OK, body };
}

/** Append a new room.paused whose correlation id is its own id. */
async function recordPause(c: pg.PoolClient, userId: string, roomId: string): Promise<RoomPause> {
  const id = ulid();
  const payload = roomPausedPayloadSchema.parse({
    roomId,
    threadId: roomId,
    correlationId: id,
    source: 'user',
  });
  await appendRoomEvent(c, INSERT_PAUSE_SQL, [id, JSON.stringify(payload), userId]);
  return { id, correlationId: id };
}

async function pause(c: pg.PoolClient, userId: string, roomId: string): Promise<Outcome> {
  const room = (await c.query<{ archived_at: Date | null }>(ROOM_STATE_SQL, [roomId, userId]))
    .rows[0];
  if (room === undefined) return roomNotFound();
  if (room.archived_at !== null) return fail(HTTP_CONFLICT, 'room_archived', 'room is archived');
  await lockRoomPause(c, userId, roomId);
  const open = await activePause(c, userId, roomId);
  const body: CreateRoomPauseResult =
    open === null
      ? { pause: await recordPause(c, userId, roomId), alreadyPaused: false }
      : { pause: open, alreadyPaused: true };
  return { status: HTTP_OK, body };
}

/** POST /v1/rooms/:roomId/pauses. */
async function handleCreate(deps: RoomPausesDeps, userId: string, roomId: string | undefined) {
  if (roomId === undefined || !ULID.test(roomId)) return invalidId('room');
  return withUserContext(deps.pool, userId, (c) => pause(c, userId, roomId));
}

/** POST /v1/rooms/:roomId/pauses/:correlationId/resume. */
async function handleResume(deps: RoomPausesDeps, userId: string, path: string) {
  const [, roomId, correlationId] = ROOM_PAUSE_RESUME_PATH.exec(path) ?? [];
  const parsed = ResumeRoomPauseParams.safeParse({ roomId, correlationId });
  if (!parsed.success) return invalidBody(parsed.error);
  return withUserContext(deps.pool, userId, (c) => resume(c, userId, parsed.data));
}

/**
 * Handle the room pause routes. POST /v1/rooms/:roomId/pauses pauses the room for the user, once:
 * a room already paused answers its pause with `alreadyPaused` true; an archived room is a 409.
 * POST /v1/rooms/:roomId/pauses/:correlationId/resume records, once, that the user chose to
 * continue a room paused by the user or at the hop limit. Another user's room or an unknown pause
 * is a 404. Pause and user-pause resume hold the room's pause advisory lock.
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
  const create = ROOM_PAUSES_PATH.exec(path);
  send(
    res,
    create === null
      ? await handleResume(deps, userId, path)
      : await handleCreate(deps, userId, create[1]),
  );
}
