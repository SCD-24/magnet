import type { IncomingMessage } from 'node:http';
import { RoomWake } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { z } from 'zod';
import {
  HTTP_CONFLICT,
  HTTP_CREATED,
  HTTP_NOT_FOUND,
  HTTP_NO_CONTENT,
  HTTP_OK,
} from './rooms-http.js';
import { ULID, agentNotFound, fail, invalidBody, invalidId, readBody } from './rooms-http.js';
import { roomNotFound } from './rooms-http.js';
import type { Outcome } from './rooms-http.js';
import { fillLead, promoteLead, recordLeadChanges } from './room-lead.js';
import type { RoomCaller } from './room-lead.js';

/** Path of one room membership; capture 1 is the room id, capture 2 the agent id. */
export const ROOM_MEMBER_PATH = /^\/v1\/rooms\/([^/]+)\/members\/([^/]+)$/;
/** Agent members per room at most (mirrors the runtime.room_member limit trigger). */
export const MAX_ROOM_MEMBERS = 8;

/** Dependencies of the member endpoints. */
export interface RoomMembersDeps {
  pool: pg.Pool;
}

/** One membership row as stored. */
export interface MemberRow {
  room_id: string;
  agent_id: string;
  wake: 'mention' | 'all';
  joined_at: Date;
}

/**
 * The public JSON shape of a membership.
 * @param row - stored membership.
 */
export const memberJson = (row: MemberRow) => ({
  room_id: row.room_id,
  agent_id: row.agent_id,
  wake: row.wake,
  joined_at: row.joined_at.toISOString(),
});

const putBody = z.object({ wake: RoomWake }).strict();

const LOCK_ROOM_SQL = `SELECT lead_agent_id FROM runtime.room
  WHERE id = $1 AND user_id = $2 FOR NO KEY UPDATE`;
const AGENT_SQL = 'SELECT 1 FROM registry.agent WHERE id = $1 AND owner_id = $2';
const MEMBER_COLUMNS = 'room_id, agent_id, wake, joined_at';
const COUNT_SQL = 'SELECT count(*)::int AS n FROM runtime.room_member WHERE room_id = $1';
const SET_WAKE_SQL = `UPDATE runtime.room_member SET wake = $3
  WHERE room_id = $1 AND agent_id = $2 RETURNING ${MEMBER_COLUMNS}`;
const ADD_SQL = `INSERT INTO runtime.room_member (room_id, user_id, agent_id, wake)
  VALUES ($1, $2, $3, $4) RETURNING ${MEMBER_COLUMNS}`;
const REMOVE_SQL = 'DELETE FROM runtime.room_member WHERE room_id = $1 AND agent_id = $2';

interface Target extends RoomCaller {
  roomId: string;
  agentId: string;
}

async function addMember(c: pg.PoolClient, t: Target, wake: string): Promise<Outcome> {
  const count = await c.query<{ n: number }>(COUNT_SQL, [t.roomId]);
  if ((count.rows[0]?.n ?? 0) >= MAX_ROOM_MEMBERS) {
    const message = `a room has at most ${String(MAX_ROOM_MEMBERS)} agent members`;
    return fail(HTTP_CONFLICT, 'member_limit', message);
  }
  const added = await c.query<MemberRow>(ADD_SQL, [t.roomId, t.userId, t.agentId, wake]);
  await fillLead(c, t.roomId, t);
  return { status: HTTP_CREATED, body: memberJson(added.rows[0] as MemberRow) };
}

async function upsertMember(c: pg.PoolClient, t: Target, wake: string): Promise<Outcome> {
  const room = await c.query(LOCK_ROOM_SQL, [t.roomId, t.userId]);
  if ((room.rowCount ?? 0) === 0) return roomNotFound();
  const owned = await c.query(AGENT_SQL, [t.agentId, t.userId]);
  if ((owned.rowCount ?? 0) === 0) return agentNotFound();
  const updated = await c.query<MemberRow>(SET_WAKE_SQL, [t.roomId, t.agentId, wake]);
  const row = updated.rows[0];
  if (row !== undefined) return { status: HTTP_OK, body: memberJson(row) };
  return addMember(c, t, wake);
}

async function putMember(deps: RoomMembersDeps, t: Target, req: IncomingMessage): Promise<Outcome> {
  if (!ULID.test(t.roomId)) return invalidId('room');
  if (!ULID.test(t.agentId)) return invalidId('agent');
  const parsed = putBody.safeParse(await readBody(req));
  if (!parsed.success) return invalidBody(parsed.error);
  const { wake } = parsed.data;
  return withUserContext(deps.pool, t.userId, (c) => upsertMember(c, t, wake));
}

async function dropMember(c: pg.PoolClient, t: Target): Promise<Outcome> {
  const room = await c.query<{ lead_agent_id: string | null }>(LOCK_ROOM_SQL, [t.roomId, t.userId]);
  const found = room.rows[0];
  if (found === undefined) return roomNotFound();
  const isLead = found.lead_agent_id === t.agentId;
  const changes = isLead ? await promoteLead(c, t.userId, t.agentId, t.roomId) : [];
  const removed = await c.query(REMOVE_SQL, [t.roomId, t.agentId]);
  if ((removed.rowCount ?? 0) === 0) return fail(HTTP_NOT_FOUND, 'not_found', 'member not found');
  await recordLeadChanges(c, t.userId, t.agentId, changes, 'member_removed');
  return { status: HTTP_NO_CONTENT };
}

async function deleteMember(deps: RoomMembersDeps, t: Target): Promise<Outcome> {
  if (!ULID.test(t.roomId)) return invalidId('room');
  if (!ULID.test(t.agentId)) return invalidId('agent');
  return withUserContext(deps.pool, t.userId, (c) => dropMember(c, t));
}

/**
 * Handle PUT (add or change wake mode) and DELETE (remove) of /v1/rooms/:id/members/:agentId.
 * Runs under the caller's tenant context: another user's room or agent is a 404. An add that
 * makes a leadless room reach 2 agents also gives it a lead; removing the lead passes the lead to
 * the earliest-joined remaining member and records `room.lead_changed`.
 * @param deps - database pool.
 * @param caller - authenticated caller and its default agent.
 * @param req - request.
 * @param path - request path.
 */
export function handleRoomMember(
  deps: RoomMembersDeps,
  caller: RoomCaller,
  req: IncomingMessage,
  path: string,
): Promise<Outcome> {
  const [, roomId = '', agentId = ''] = ROOM_MEMBER_PATH.exec(path) ?? [];
  const target = { userId: caller.userId, defaultAgentId: caller.defaultAgentId, roomId, agentId };
  return req.method === 'DELETE' ? deleteMember(deps, target) : putMember(deps, target, req);
}
