/** Parameterized reads of the `rooms` tool; every statement runs as `agent_worker_rooms`. */
import type pg from 'pg';
import type { TurnRow } from './page.js';

/** The only role granted the rooms tables for the worker; transaction-local. */
export const ROOMS_ROLE_SQL = 'SET LOCAL ROLE agent_worker_rooms';
/** Most rooms `rooms.list` returns. */
export const ROOMS_LIST_MAX = 100;
/** Tool error for a room the agent cannot use: missing, archived, malformed id or not a member. */
export const ROOMS_NOT_FOUND_TEXT = 'not_found: no such room among your rooms';
/** The shape of a room or message id. */
export const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

const LIST_SQL = `SELECT r.id, r.title FROM runtime.room r
  JOIN runtime.room_member m ON m.room_id = r.id AND m.user_id = r.user_id
  WHERE r.user_id = $1 AND m.agent_id = $2 AND r.archived_at IS NULL
  ORDER BY r.id DESC LIMIT $3`;
const MEMBER_SQL = `SELECT 1 FROM runtime.room r
  JOIN runtime.room_member m ON m.room_id = r.id AND m.user_id = r.user_id
  WHERE r.user_id = $1 AND m.agent_id = $2 AND r.id = $3 AND r.archived_at IS NULL`;
const TURN_COLUMNS = 't.id, t.agent_id, t.role, t.content, t.created_at, t.origin';
/** Newest first, as services/memory-engine/src/context.ts orders a thread. */
const TURN_ORDER = `ORDER BY t.created_at DESC, (t.role = 'user') ASC, t.id DESC`;
const LATEST_SQL = `SELECT ${TURN_COLUMNS} FROM history.interaction_turn t
  WHERE t.thread_id = $1 ${TURN_ORDER} LIMIT $2`;
const HAS_TURN_SQL = 'SELECT 1 FROM history.interaction_turn WHERE thread_id = $1 AND id = $2';
const BEFORE_SQL = `WITH cur AS (
    SELECT created_at, (role = 'user') AS is_user, id FROM history.interaction_turn
    WHERE thread_id = $1 AND id = $2)
  SELECT ${TURN_COLUMNS} FROM history.interaction_turn t, cur
  WHERE t.thread_id = $1 AND (t.created_at < cur.created_at
    OR (t.created_at = cur.created_at AND ((t.role = 'user') > cur.is_user
      OR ((t.role = 'user') = cur.is_user AND t.id < cur.id))))
  ${TURN_ORDER} LIMIT $3`;
const HANDLES_SQL = 'SELECT agent_id, handle FROM registry.room_author_handles($1::text[])';

async function listRooms(c: pg.PoolClient, userId: string, agentId: string) {
  const res = await c.query<{ id: string; title: string }>(LIST_SQL, [
    userId,
    agentId,
    ROOMS_LIST_MAX,
  ]);
  return res.rows;
}

/** True when the agent is a member of the unarchived room in the user's tenant. */
async function isMember(c: pg.PoolClient, userId: string, agentId: string, roomId: string) {
  const res = await c.query(MEMBER_SQL, [userId, agentId, roomId]);
  return res.rowCount !== 0;
}

async function latestTurns(c: pg.PoolClient, roomId: string, rows: number) {
  return (await c.query<TurnRow>(LATEST_SQL, [roomId, rows])).rows;
}

async function hasTurn(c: pg.PoolClient, roomId: string, turnId: string) {
  return (await c.query(HAS_TURN_SQL, [roomId, turnId])).rowCount !== 0;
}

async function turnsBefore(c: pg.PoolClient, q: { roomId: string; before: string; limit: number }) {
  return (await c.query<TurnRow>(BEFORE_SQL, [q.roomId, q.before, q.limit])).rows;
}

/** Handles of the agents that wrote the given turns, in one call to the definer function. */
async function authorHandles(c: pg.PoolClient, turns: TurnRow[]): Promise<Map<string, string>> {
  const ids = [
    ...new Set(
      turns.flatMap((t) => (t.role === 'agent' && t.agent_id !== null ? [t.agent_id] : [])),
    ),
  ];
  if (ids.length === 0) return new Map();
  const res = await c.query<{ agent_id: string; handle: string }>(HANDLES_SQL, [ids]);
  return new Map(res.rows.map((r) => [r.agent_id, r.handle]));
}

/** The statements the executor runs, grouped so tests can stub nothing but the pool. */
export const roomsQueries = {
  ...{ listRooms, isMember, latestTurns, hasTurn },
  ...{ turnsBefore, authorHandles },
};
