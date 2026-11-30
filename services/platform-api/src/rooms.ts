import type { IncomingMessage, ServerResponse } from 'node:http';
import { CreateRoom, UpdateRoom } from '@magnet/api-contract';
import type { Room, RoomDetail } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { ulid } from 'ulid';
import { z } from 'zod';
import { parseLimit } from './paging.js';
import { initialLead, refuseLeadClear } from './room-lead.js';
import type { RoomCaller } from './room-lead.js';
import { ROOM_MEMBER_PATH, handleRoomMember, memberJson } from './room-members.js';
import { activePause } from './room-pauses.js';
import type { MemberRow } from './room-members.js';
import {
  HTTP_BAD_REQUEST,
  HTTP_CONFLICT,
  HTTP_CREATED,
  HTTP_NO_CONTENT,
  HTTP_OK,
  ULID,
  agentNotFound,
  fail,
  invalidBody,
  invalidField,
  invalidId,
  readBody,
  roomNotFound,
  send,
} from './rooms-http.js';
import type { Outcome } from './rooms-http.js';

/** Path of the rooms collection (GET list, POST create). */
export const ROOMS_PATH = '/v1/rooms';
/** Path of one room; capture 1 is the room id (GET, PATCH, DELETE). */
export const ROOM_PATH = /^\/v1\/rooms\/([^/]+)$/;

/** Dependencies of the room endpoints. */
export interface RoomsDeps {
  pool: pg.Pool;
}

interface RoomRow {
  id: string;
  title: string;
  lead_agent_id: string | null;
  archived_at: Date | null;
  version: number;
  created_at: Date;
}

const COLUMNS = 'id, title, lead_agent_id, archived_at, version, created_at';
const MEMBER_COLUMNS = 'room_id, agent_id, wake, joined_at';
const LIST_SQL = `SELECT ${COLUMNS} FROM runtime.room
  WHERE user_id = $1 AND ($2::text IS NULL OR id < $2)
    AND ($3::boolean OR archived_at IS NULL)
  ORDER BY id DESC LIMIT $4`;
/** LIST_SQL narrowed to the rooms agent $5 is a member of (see agent-worker rooms LIST_SQL). */
const AGENT_LIST_SQL = `SELECT r.id, r.title, r.lead_agent_id, r.archived_at, r.version,
    r.created_at FROM runtime.room r
  JOIN runtime.room_member m ON m.room_id = r.id AND m.user_id = r.user_id
  WHERE r.user_id = $1 AND ($2::text IS NULL OR r.id < $2)
    AND ($3::boolean OR r.archived_at IS NULL) AND m.agent_id = $5
  ORDER BY r.id DESC LIMIT $4`;
const OWNED_COUNT_SQL = `SELECT count(*)::int AS n FROM registry.agent
  WHERE owner_id = $1 AND id = ANY($2::text[])`;
const INSERT_ROOM_SQL = `INSERT INTO runtime.room (id, user_id, title, lead_agent_id)
  VALUES ($1, $2, $3, $4) RETURNING ${COLUMNS}`;
const INSERT_MEMBERS_SQL = `INSERT INTO runtime.room_member (room_id, user_id, agent_id, wake)
  SELECT $1::text, $2::text, a, $3::text FROM unnest($4::text[]) WITH ORDINALITY AS t(a, n)
  ORDER BY n RETURNING ${MEMBER_COLUMNS}`;
const GET_SQL = `SELECT ${COLUMNS} FROM runtime.room WHERE id = $1 AND user_id = $2`;
const LOCK_SQL = `SELECT ${COLUMNS} FROM runtime.room WHERE id = $1 AND user_id = $2
  FOR NO KEY UPDATE`;
const MEMBERS_SQL = `SELECT ${MEMBER_COLUMNS} FROM runtime.room_member
  WHERE room_id = $1 ORDER BY joined_at, agent_id`;
const IS_MEMBER_SQL = 'SELECT 1 FROM runtime.room_member WHERE room_id = $1 AND agent_id = $2';
const AGENT_OWNED_SQL = 'SELECT 1 FROM registry.agent WHERE id = $1 AND owner_id = $2';
const PURGE_SQL = 'SELECT runtime.purge_room($1, $2) AS outcome';
const UPDATE_SQL = `UPDATE runtime.room
  SET title = $2, lead_agent_id = $3, archived_at = $4, version = version + 1
  WHERE id = $1 RETURNING ${COLUMNS}`;

/** The version of the room the caller last saw; the update is refused if it has moved on. */
const expectedVersion = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

/**
 * Whether a request is one of the room routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isRoomRoute(method: string | undefined, path: string): boolean {
  if (path === ROOMS_PATH) return method === 'GET' || method === 'POST';
  if (ROOM_PATH.test(path)) return method === 'GET' || method === 'PATCH' || method === 'DELETE';
  return ROOM_MEMBER_PATH.test(path) && (method === 'PUT' || method === 'DELETE');
}

/**
 * The public JSON shape of a room.
 * @param row - stored room.
 */
const roomJson = (row: RoomRow): Room => ({
  id: row.id,
  title: row.title,
  lead_agent_id: row.lead_agent_id,
  archived_at: row.archived_at === null ? null : row.archived_at.toISOString(),
  version: row.version,
  created_at: row.created_at.toISOString(),
});

async function list(deps: RoomsDeps, userId: string, q: URLSearchParams): Promise<Outcome> {
  const token = q.get('pageToken') ?? '';
  const limit = parseLimit(q.get('limit'));
  if (token !== '' && !ULID.test(token)) {
    return fail(HTTP_BAD_REQUEST, 'invalid_page_token', 'invalid pageToken');
  }
  if (limit === undefined) return fail(HTTP_BAD_REQUEST, 'invalid_limit', 'invalid limit');
  const agentId = q.get('agent_id');
  if (agentId !== null && !ULID.test(agentId)) return invalidId('agent');
  const withArchived = q.get('include_archived') === 'true';
  const params = [userId, token === '' ? null : token, withArchived, limit];
  if (agentId !== null) params.push(agentId);
  const sql = agentId === null ? LIST_SQL : AGENT_LIST_SQL;
  return withUserContext(deps.pool, userId, async (c): Promise<Outcome> => {
    const rows = (await c.query<RoomRow>(sql, params)).rows;
    const last = rows[rows.length - 1];
    const nextPageToken = rows.length === limit && last !== undefined ? last.id : '';
    return { status: HTTP_OK, body: { rooms: rows.map(roomJson), nextPageToken } };
  });
}

async function ownedCount(c: pg.PoolClient, userId: string, ids: string[]): Promise<number> {
  const r = await c.query<{ n: number }>(OWNED_COUNT_SQL, [userId, ids]);
  return r.rows[0]?.n ?? 0;
}

async function insertRoom(c: pg.PoolClient, caller: RoomCaller, v: CreateRoom): Promise<Outcome> {
  const { userId } = caller;
  if ((await ownedCount(c, userId, v.agent_ids)) !== v.agent_ids.length) return agentNotFound();
  const id = ulid();
  const lead = initialLead(v.agent_ids, v.lead_agent_id, caller.defaultAgentId);
  const room = await c.query<RoomRow>(INSERT_ROOM_SQL, [id, userId, v.title, lead]);
  const members = await c.query<MemberRow>(INSERT_MEMBERS_SQL, [id, userId, v.wake, v.agent_ids]);
  const body = { ...roomJson(room.rows[0] as RoomRow), members: members.rows.map(memberJson) };
  return { status: HTTP_CREATED, body };
}

async function create(deps: RoomsDeps, caller: RoomCaller, req: IncomingMessage): Promise<Outcome> {
  const parsed = CreateRoom.safeParse(await readBody(req));
  if (!parsed.success) return invalidBody(parsed.error);
  const value = parsed.data;
  return withUserContext(deps.pool, caller.userId, (c) => insertRoom(c, caller, value));
}

async function getRoom(deps: RoomsDeps, userId: string, roomId: string): Promise<Outcome> {
  if (!ULID.test(roomId)) return invalidId('room');
  return withUserContext(deps.pool, userId, async (c): Promise<Outcome> => {
    const room = (await c.query<RoomRow>(GET_SQL, [roomId, userId])).rows[0];
    if (room === undefined) return roomNotFound();
    const members = await c.query<MemberRow>(MEMBERS_SQL, [roomId]);
    const body: RoomDetail = {
      ...roomJson(room),
      members: members.rows.map(memberJson),
      active_pause: await activePause(c, userId, roomId),
    };
    return { status: HTTP_OK, body };
  });
}

type Patch = UpdateRoom;

/** Validate an update body: the contract's editable fields plus `expected_version`. */
function parsePatch(raw: unknown): Outcome | { patch: Patch; expected: number } {
  const { expected_version: version, ...fields } =
    typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const expected = expectedVersion.safeParse(version);
  const patch = UpdateRoom.safeParse(typeof raw === 'object' && raw !== null ? fields : raw);
  const issues = [
    ...(expected.success
      ? []
      : expected.error.issues.map((i) => ({ ...i, path: ['expected_version'] }))),
    ...(patch.success ? [] : patch.error.issues),
  ];
  if (!expected.success || !patch.success) return invalidBody(new z.ZodError(issues));
  return { patch: patch.data, expected: expected.data };
}

/** Resolve the archived_at the patch asks for (an archived room keeps its original instant). */
function nextArchivedAt(row: RoomRow, patch: Patch): Date | null {
  if (patch.archived === undefined) return row.archived_at;
  if (!patch.archived) return null;
  return row.archived_at ?? new Date();
}

async function checkLead(c: pg.PoolClient, userId: string, row: RoomRow, lead: string) {
  if ((await c.query(AGENT_OWNED_SQL, [lead, userId])).rowCount === 0) return agentNotFound();
  if ((await c.query(IS_MEMBER_SQL, [row.id, lead])).rowCount === 0) {
    return invalidField('lead_agent_id', 'lead_agent_id must be a member of the room');
  }
  return null;
}

/** Check the lead a patch asks for: clearing needs a 1-agent room, a new lead must be a member. */
async function validateLead(
  c: pg.PoolClient,
  userId: string,
  row: RoomRow,
  requested: string | null | undefined,
): Promise<Outcome | null> {
  if (requested === null) return refuseLeadClear(c, row.id);
  if (requested === undefined || requested === row.lead_agent_id) return null;
  return checkLead(c, userId, row, requested);
}

async function applyPatch(
  c: pg.PoolClient,
  userId: string,
  target: { roomId: string; expected: number },
  patch: Patch,
): Promise<Outcome> {
  const row = (await c.query<RoomRow>(LOCK_SQL, [target.roomId, userId])).rows[0];
  if (row === undefined) return roomNotFound();
  if (row.version !== target.expected) {
    const extra = { room: roomJson(row) };
    return fail(HTTP_CONFLICT, 'version_conflict', 'room was changed; reload it', extra);
  }
  const bad = await validateLead(c, userId, row, patch.lead_agent_id);
  if (bad !== null) return bad;
  const lead = patch.lead_agent_id === undefined ? row.lead_agent_id : patch.lead_agent_id;
  const params = [row.id, patch.title ?? row.title, lead, nextArchivedAt(row, patch)];
  const saved = await c.query<RoomRow>(UPDATE_SQL, params);
  return { status: HTTP_OK, body: roomJson(saved.rows[0] as RoomRow) };
}

async function update(
  deps: RoomsDeps,
  userId: string,
  roomId: string,
  req: IncomingMessage,
): Promise<Outcome> {
  if (!ULID.test(roomId)) return invalidId('room');
  const parsed = parsePatch(await readBody(req));
  if (!('patch' in parsed)) return parsed;
  const { patch, expected } = parsed;
  const target = { roomId, expected };
  return withUserContext(deps.pool, userId, (c) => applyPatch(c, userId, target, patch));
}

/** Permanently delete an archived room; the SQL function re-checks tenant and archived state. */
async function remove(deps: RoomsDeps, userId: string, roomId: string): Promise<Outcome> {
  if (!ULID.test(roomId)) return invalidId('room');
  return withUserContext(deps.pool, userId, async (c): Promise<Outcome> => {
    const r = await c.query<{ outcome: string }>(PURGE_SQL, [roomId, ulid()]);
    const outcome = r.rows[0]?.outcome;
    if (outcome === 'not_archived') {
      return fail(HTTP_CONFLICT, 'not_archived', 'archive the room before deleting it');
    }
    return outcome === 'deleted' ? { status: HTTP_NO_CONTENT } : roomNotFound();
  });
}

function route(
  deps: RoomsDeps,
  caller: RoomCaller,
  req: IncomingMessage,
  path: string,
  q: URLSearchParams,
): Promise<Outcome> {
  const { userId } = caller;
  if (path === ROOMS_PATH)
    return req.method === 'POST' ? create(deps, caller, req) : list(deps, userId, q);
  const roomId = ROOM_PATH.exec(path)?.[1];
  if (roomId === undefined) return handleRoomMember(deps, caller, req, path);
  if (req.method === 'DELETE') return remove(deps, userId, roomId);
  return req.method === 'PATCH' ? update(deps, userId, roomId, req) : getRoom(deps, userId, roomId);
}

/**
 * Handle the room routes: GET and POST /v1/rooms, GET, PATCH and DELETE (permanent, archived
 * rooms only) /v1/rooms/:id, PUT and DELETE
 * /v1/rooms/:id/members/:agentId. Every query runs under the caller's tenant context, so
 * another user's room or agent is indistinguishable from a missing one (404).
 * @param deps - database pool.
 * @param caller - authenticated caller and its default agent (a 2+ agent room's default lead).
 * @param req - request.
 * @param path - request path.
 * @param q - query parameters.
 * @param res - response.
 */
export async function handleRooms(
  deps: RoomsDeps,
  caller: RoomCaller,
  req: IncomingMessage,
  path: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  send(res, await route(deps, caller, req, path, q));
}
