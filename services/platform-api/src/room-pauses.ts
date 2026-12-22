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

export const ROOM_PAUSES_PATH = /^\/v1\/rooms\/([^/]+)\/pauses$/;
export const ROOM_PAUSE_RESUME_PATH = /^\/v1\/rooms\/([^/]+)\/pauses\/([^/]+)\/resume$/;

export interface RoomPausesDeps {
  pool: pg.Pool;
}

const ROOM_SQL = 'SELECT 1 FROM runtime.room WHERE id = $1 AND user_id = $2';
const ROOM_STATE_SQL = 'SELECT archived_at FROM runtime.room WHERE id = $1 AND user_id = $2';
const LOCK_SQL = `SELECT pg_advisory_xact_lock(
  hashtextextended('room-pause:' || $1::text || ':' || $2::text, 0))`;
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
const HELD_SQL = `SELECT d.payload->'heldAgentIds' AS held, d.payload->>'recipientAgentId' AS recipient
  FROM event_log.event d
  JOIN event_log.event r ON r.id = d.payload->>'messageId' AND r.user_id = d.user_id
    AND r.type = 'agent.reply' AND r.trust = 'untrusted'
  WHERE d.type = 'agent.message.dropped' AND d.payload->>'reason' IN ('hop_limit', 'wake_limit')
    AND d.payload->>'threadId' = $1 AND d.payload->>'correlationId' = $2 AND d.user_id = $3
  ORDER BY d.id`;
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

export function isRoomPauseRoute(method: string | undefined, path: string): boolean {
  return method === 'POST' && (ROOM_PAUSES_PATH.test(path) || ROOM_PAUSE_RESUME_PATH.test(path));
}

async function lockRoomPause(c: pg.PoolClient, userId: string, roomId: string): Promise<void> {
  await c.query(LOCK_SQL, [userId, roomId]);
}

export async function activePause(
  c: pg.PoolClient,
  userId: string,
  roomId: string,
): Promise<RoomPause | null> {
  const id = (await c.query<{ id: string }>(OPEN_PAUSE_SQL, [userId, roomId])).rows[0]?.id;
  return id === undefined ? null : { id, correlationId: id };
}

function heldAgents(rows: HeldRow[]): string[] {
  const ids = rows.flatMap(({ held, recipient }) => [
    ...(recipient === null ? [] : [recipient]),
    ...(Array.isArray(held) ? held.filter((a): a is string => typeof a === 'string') : []),
  ]);
  return [...new Set(ids)];
}

async function appendRoomEvent(c: pg.PoolClient, sql: string, params: unknown[]): Promise<number> {
  await c.query('SET LOCAL ROLE platform_api_room_events');
  return (await c.query(sql, params)).rowCount ?? 0;
}

async function recordResume(
  c: pg.PoolClient,
  userId: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  return (await appendRoomEvent(c, INSERT_SQL, [ulid(), JSON.stringify(payload), userId])) !== 0;
}

async function splitByMembership(c: pg.PoolClient, roomId: string, held: string[]) {
  const rows = (await c.query<{ agent_id: string }>(MEMBERS_SQL, [roomId])).rows;
  const members = new Set(rows.map((m) => m.agent_id));
  return {
    resumedAgentIds: held.filter((a) => members.has(a)),
    skippedAgentIds: held.filter((a) => !members.has(a)),
  };
}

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

async function handleCreate(deps: RoomPausesDeps, userId: string, roomId: string | undefined) {
  if (roomId === undefined || !ULID.test(roomId)) return invalidId('room');
  return withUserContext(deps.pool, userId, (c) => pause(c, userId, roomId));
}

async function handleResume(deps: RoomPausesDeps, userId: string, path: string) {
  const [, roomId, correlationId] = ROOM_PAUSE_RESUME_PATH.exec(path) ?? [];
  const parsed = ResumeRoomPauseParams.safeParse({ roomId, correlationId });
  if (!parsed.success) return invalidBody(parsed.error);
  return withUserContext(deps.pool, userId, (c) => resume(c, userId, parsed.data));
}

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
