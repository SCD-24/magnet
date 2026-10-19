import type { IncomingMessage, ServerResponse } from 'node:http';
import { consumeTarget } from './faults.js';
import { AGENT_A_ID, AGENT_B_ID, AGENT_C_ID } from './ids.js';
import {
  STATUS_BAD_REQUEST,
  STATUS_CONFLICT,
  STATUS_CREATED,
  STATUS_NO_CONTENT,
  STATUS_NOT_FOUND,
  STATUS_OK,
  readBody,
  sendJson,
} from './http.js';

interface MockRoom {
  id: string;
  title: string;
  lead_agent_id: string | null;
  archived_at: string | null;
  version: number;
  created_at: string;
  members: { room_id: string; agent_id: string; wake: string; joined_at: string }[];
}

const CREATED_AT = '2026-03-01T09:00:00.000Z';
const ROOM_PATH = /^\/v1\/rooms\/([^/]+)$/;
const MEMBER_PATH = /^\/v1\/rooms\/([^/]+)\/members\/([^/]+)$/;
/** The Platform's cap on agent members of one room. */
const MAX_MEMBERS = 8;
const KNOWN_AGENTS: readonly string[] = [AGENT_A_ID, AGENT_B_ID, AGENT_C_ID];

function member(roomId: string, agentId: string) {
  return { room_id: roomId, agent_id: agentId, wake: 'mention', joined_at: CREATED_AT };
}

const seedRooms = (): MockRoom[] => [
  {
    id: 'e2e-room-launch',
    title: 'Launch plan',
    lead_agent_id: AGENT_A_ID,
    archived_at: null,
    version: 1,
    created_at: CREATED_AT,
    members: [member('e2e-room-launch', AGENT_A_ID), member('e2e-room-launch', AGENT_B_ID)],
  },
  {
    id: 'e2e-room-retro',
    title: 'Old retro',
    lead_agent_id: null,
    archived_at: '2026-03-02T09:00:00.000Z',
    version: 2,
    created_at: CREATED_AT,
    members: [member('e2e-room-retro', AGENT_A_ID)],
  },
];

let rooms = seedRooms();

/** Restores the seeded rooms. */
export function resetRooms(): void {
  rooms = seedRooms();
}

/**
 * Removes a permanently deleted agent from every room's members; a room it led loses its lead.
 * @param agentId - the deleted agent.
 */
export function dropAgentFromRooms(agentId: string): void {
  for (const room of rooms) {
    room.members = room.members.filter((m) => m.agent_id !== agentId);
    if (room.lead_agent_id === agentId) room.lead_agent_id = null;
  }
}

function parse(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw || '{}') as Record<string, unknown>;
  } catch {
    return {};
  }
}

const summary = (room: MockRoom): Omit<MockRoom, 'members'> => ({
  id: room.id,
  title: room.title,
  lead_agent_id: room.lead_agent_id,
  archived_at: room.archived_at,
  version: room.version,
  created_at: room.created_at,
});

function create(body: Record<string, unknown>): MockRoom | null {
  const agentIds = body.agent_ids;
  if (typeof body.title !== 'string' || !body.title) return null;
  if (!Array.isArray(agentIds) || agentIds.length === 0) return null;
  const id = `e2e-room-${String(rooms.length + 1)}`;
  const lead = typeof body.lead_agent_id === 'string' ? body.lead_agent_id : null;
  return {
    id,
    title: body.title,
    lead_agent_id: lead,
    archived_at: null,
    version: 1,
    created_at: CREATED_AT,
    members: (agentIds as string[]).map((agentId) => member(id, agentId)),
  };
}

function patch(room: MockRoom, body: Record<string, unknown>): boolean {
  if (body.expected_version !== room.version) return false;
  if (typeof body.title === 'string') room.title = body.title;
  if ('lead_agent_id' in body) room.lead_agent_id = (body.lead_agent_id as string | null) ?? null;
  if (typeof body.archived === 'boolean') {
    room.archived_at = body.archived ? new Date().toISOString() : null;
  }
  room.version += 1;
  return true;
}

async function handleWrite(req: IncomingMessage, res: ServerResponse, id?: string): Promise<void> {
  const body = parse(await readBody(req));
  if (!id) {
    const made = create(body);
    if (!made) return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_request' });
    rooms.unshift(made);
    return sendJson(res, STATUS_CREATED, made);
  }
  const room = rooms.find((candidate) => candidate.id === id);
  if (!room) return sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  if (!patch(room, body)) {
    return sendJson(res, STATUS_CONFLICT, { code: 'version_conflict', room: summary(room) });
  }
  return sendJson(res, STATUS_OK, summary(room));
}

function handleRead(res: ServerResponse, url: URL, id?: string): void {
  if (id) {
    const room = rooms.find((candidate) => candidate.id === id);
    if (room) sendJson(res, STATUS_OK, room);
    else sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
    return;
  }
  const all = url.searchParams.get('include_archived') === 'true';
  const listed = rooms.filter((room) => all || room.archived_at === null).map(summary);
  sendJson(res, STATUS_OK, { rooms: listed, nextPageToken: '' });
}

function handleDelete(res: ServerResponse, id: string): void {
  const index = rooms.findIndex((candidate) => candidate.id === id);
  const room = rooms[index];
  if (!room) return sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  if (room.archived_at === null) return sendJson(res, STATUS_CONFLICT, { code: 'not_archived' });
  rooms.splice(index, 1);
  res.writeHead(STATUS_NO_CONTENT).end();
}

function putMember(res: ServerResponse, room: MockRoom, agentId: string, raw: string): void {
  const wake = parse(raw).wake;
  if (wake !== 'mention' && wake !== 'all') {
    return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_request' });
  }
  if (!KNOWN_AGENTS.includes(agentId))
    return sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  const existing = room.members.find((m) => m.agent_id === agentId);
  if (existing) {
    existing.wake = wake;
    return sendJson(res, STATUS_OK, existing);
  }
  if (room.members.length >= MAX_MEMBERS) return memberLimit(res);
  const added = { ...member(room.id, agentId), wake };
  room.members.push(added);
  sendJson(res, STATUS_CREATED, added);
}

function memberLimit(res: ServerResponse): void {
  const message = `a room has at most ${String(MAX_MEMBERS)} agent members`;
  sendJson(res, STATUS_CONFLICT, { code: 'member_limit', message });
}

function dropMember(res: ServerResponse, room: MockRoom, agentId: string): void {
  if (room.lead_agent_id === agentId) {
    return sendJson(res, STATUS_CONFLICT, { code: 'lead_cannot_leave' });
  }
  const index = room.members.findIndex((m) => m.agent_id === agentId);
  if (index < 0) return sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  room.members.splice(index, 1);
  res.writeHead(STATUS_NO_CONTENT).end();
}

/** PUT (add or change wake) and DELETE of /v1/rooms/:id/members/:agentId, with the real 409s. */
async function handleMember(req: IncomingMessage, res: ServerResponse, ids: string[]) {
  const [roomId = '', agentId = ''] = ids;
  const raw = await readBody(req);
  const fault = consumeTarget('room-member');
  if (fault === 'conflict') return memberLimit(res);
  if (fault && 'status' in fault) return sendJson(res, fault.status, fault.body);
  const room = rooms.find((candidate) => candidate.id === roomId);
  if (!room) return sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  if (req.method === 'PUT') putMember(res, room, agentId, raw);
  else dropMember(res, room, agentId);
}

/**
 * Serves the rooms routes: GET/POST /v1/rooms and GET/PATCH /v1/rooms/:id (the PATCH honours
 * `expected_version` and answers 409 `version_conflict` with the fresh room), and PUT/DELETE
 * /v1/rooms/:id/members/:agentId (409 `member_limit` at 8, 409 `lead_cannot_leave`; the
 * `room-member` fault makes them fail, or with mode 'conflict' answer one `member_limit`).
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to rooms.
 */
export function handleRooms(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  const [, roomPart, agentPart] = MEMBER_PATH.exec(url.pathname) ?? [];
  const memberIds =
    roomPart && agentPart ? [roomPart, agentPart].map(decodeURIComponent) : undefined;
  if (memberIds && (req.method === 'PUT' || req.method === 'DELETE')) {
    void handleMember(req, res, memberIds);
    return true;
  }
  const one = ROOM_PATH.exec(url.pathname);
  const id = one ? decodeURIComponent(one[1] as string) : undefined;
  if (url.pathname !== '/v1/rooms' && !one) return false;
  if (req.method === 'GET') handleRead(res, url, id);
  else if (req.method === 'DELETE' && id) handleDelete(res, id);
  else if ((req.method === 'POST' && !id) || (req.method === 'PATCH' && id)) {
    void handleWrite(req, res, id);
  } else sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  return true;
}
