import type { IncomingMessage, ServerResponse } from 'node:http';
import { getCreated } from './created.js';
import { consumeTarget } from './faults.js';
import { historyBody } from './history.js';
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
import { clearsRequiredLead, earliestMember, fillLead, leadOf } from './roomLead.js';
import { activePauseOf, handlePauseRoutes, resetRoomPauses, type RoomEvent } from './roomPauses.js';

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

const LEADLESS_ID = 'e2e-room-leadless';
const SEED_LEADLESS_PATH = '/v1/__mock/rooms/leadless';

const leadlessRoom = (): MockRoom => ({
  id: LEADLESS_ID,
  title: 'Design review',
  lead_agent_id: null,
  archived_at: null,
  version: 1,
  created_at: CREATED_AT,
  members: [member(LEADLESS_ID, AGENT_A_ID), member(LEADLESS_ID, AGENT_B_ID)],
});

function seedLeadless(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  if (req.method !== 'POST' || url.pathname !== SEED_LEADLESS_PATH) return false;
  if (!rooms.some((room) => room.id === LEADLESS_ID)) rooms.push(leadlessRoom());
  sendJson(res, STATUS_CREATED, leadlessRoom());
  return true;
}

const SOLO_ID = 'e2e-room-solo';
const SEED_SOLO_PATH = '/v1/__mock/rooms/solo';
const CLEAR_PATH = '/v1/__mock/rooms/clear';

const soloRoom = (): MockRoom => ({
  id: SOLO_ID,
  title: 'Solo',
  lead_agent_id: AGENT_A_ID,
  archived_at: null,
  version: 1,
  created_at: CREATED_AT,
  members: [member(SOLO_ID, AGENT_A_ID)],
});

function seedSolo(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  if (req.method !== 'POST') return false;
  if (url.pathname === CLEAR_PATH) {
    rooms = [];
    res.writeHead(STATUS_NO_CONTENT).end();
    return true;
  }
  if (url.pathname !== SEED_SOLO_PATH) return false;
  if (!rooms.some((room) => room.id === SOLO_ID)) rooms.push(soloRoom());
  sendJson(res, STATUS_CREATED, soloRoom());
  return true;
}

let roomEvents = new Map<string, RoomEvent[]>();

export function resetRooms(): void {
  rooms = seedRooms();
  roomEvents = new Map();
  resetRoomPauses();
}

export function dropAgentFromRooms(agentId: string): void {
  for (const room of rooms) leaveRoom(room, agentId, 'agent_deleted');
}

function leaveRoom(room: MockRoom, agentId: string, reason: string): void {
  room.members = room.members.filter((m) => m.agent_id !== agentId);
  if (room.lead_agent_id !== agentId) return;
  const next = earliestMember(room.members);
  room.lead_agent_id = next?.agent_id ?? null;
  room.version += 1;
  if (!next) return;
  const payload = {
    roomId: room.id,
    leadAgentId: next.agent_id,
    previousLeadAgentId: agentId,
    reason,
  };
  const id = `e2e-z-lead-changed-${room.id}-${String(room.version)}`;
  historyOf(room.id).push({
    id,
    type: 'room.lead_changed',
    payload,
    occurred_at: new Date().toISOString(),
  });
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

function create(body: Record<string, unknown>, defaultAgentId?: string): MockRoom | null {
  const agentIds = body.agent_ids;
  if (typeof body.title !== 'string' || !body.title) return null;
  if (!Array.isArray(agentIds) || agentIds.length === 0) return null;
  const id = `e2e-room-${String(rooms.length + 1)}`;
  const lead = leadOf(body, agentIds as string[], defaultAgentId) ?? null;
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

async function handleWrite(req: IncomingMessage, res: ServerResponse, id?: string, def?: string) {
  const body = parse(await readBody(req));
  if (!id) {
    const made = create(body, def);
    if (!made) return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_request' });
    rooms.unshift(made);
    return sendJson(res, STATUS_CREATED, made);
  }
  const room = rooms.find((candidate) => candidate.id === id);
  if (!room) return sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  if (clearsRequiredLead(room, body)) {
    const message = 'a room with 2 or more agents must have a lead';
    return sendJson(res, STATUS_CONFLICT, { code: 'lead_required', message });
  }
  if (!patch(room, body)) {
    return sendJson(res, STATUS_CONFLICT, { code: 'version_conflict', room: summary(room) });
  }
  return sendJson(res, STATUS_OK, summary(room));
}

function handleRead(res: ServerResponse, url: URL, id?: string): void {
  if (id) {
    const room = rooms.find((candidate) => candidate.id === id);
    const pause = activePauseOf(roomEvents.get(id) ?? []);
    if (room) sendJson(res, STATUS_OK, { ...room, active_pause: pause });
    else sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
    return;
  }
  const all = url.searchParams.get('include_archived') === 'true';
  const agentId = url.searchParams.get('agent_id');
  const listed = rooms
    .filter((room) => all || room.archived_at === null)
    .filter((room) => agentId === null || room.members.some((m) => m.agent_id === agentId))
    .map(summary);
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

interface MemberWrite {
  room: MockRoom;
  agentId: string;
  raw: string;
  defaultAgentId?: string;
}

function putMember(res: ServerResponse, { room, agentId, raw, defaultAgentId }: MemberWrite) {
  const wake = parse(raw).wake;
  if (wake !== 'mention' && wake !== 'all') {
    return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_request' });
  }
  if (!KNOWN_AGENTS.includes(agentId) && !getCreated().some((agent) => agent.id === agentId))
    return sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  const existing = room.members.find((m) => m.agent_id === agentId);
  if (existing) {
    existing.wake = wake;
    return sendJson(res, STATUS_OK, existing);
  }
  if (room.members.length >= MAX_MEMBERS) return memberLimit(res);
  const added = { ...member(room.id, agentId), wake };
  room.members.push(added);
  fillLead(room, defaultAgentId);
  sendJson(res, STATUS_CREATED, added);
}

function memberLimit(res: ServerResponse): void {
  const message = `a room has at most ${String(MAX_MEMBERS)} agent members`;
  sendJson(res, STATUS_CONFLICT, { code: 'member_limit', message });
}

function dropMember(res: ServerResponse, room: MockRoom, agentId: string): void {
  if (!room.members.some((m) => m.agent_id === agentId)) {
    return sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  }
  leaveRoom(room, agentId, 'member_removed');
  res.writeHead(STATUS_NO_CONTENT).end();
}

async function handleMember(
  req: IncomingMessage,
  res: ServerResponse,
  ids: string[],
  def?: string,
) {
  const [roomId = '', agentId = ''] = ids;
  const raw = await readBody(req);
  const fault = consumeTarget('room-member');
  if (fault === 'conflict') return memberLimit(res);
  if (fault && 'status' in fault) return sendJson(res, fault.status, fault.body);
  const room = rooms.find((candidate) => candidate.id === roomId);
  if (!room) return sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  if (req.method === 'PUT') putMember(res, { room, agentId, raw, defaultAgentId: def });
  else dropMember(res, room, agentId);
}

const SEED_EVENTS_PATH = /^\/v1\/__mock\/rooms\/([^/]+)\/events$/;
const ROOM_THREAD_EVENTS = /^\/v1\/threads\/([^/]+)\/events$/;

function historyOf(roomId: string): RoomEvent[] {
  const events = roomEvents.get(roomId) ?? [];
  roomEvents.set(roomId, events);
  return events;
}

async function seedEvent(req: IncomingMessage, res: ServerResponse, roomId: string) {
  const event = parse(await readBody(req)).event as RoomEvent | undefined;
  if (!event || typeof event.id !== 'string') {
    return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_request' });
  }
  historyOf(roomId).push(event);
  res.writeHead(STATUS_NO_CONTENT).end();
}

const pauseStore = {
  room: (id: string) => rooms.find((candidate) => candidate.id === id),
  history: historyOf,
};

function handlePauses(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  if (handlePauseRoutes(req.method, url.pathname, res, pauseStore)) return true;
  const ids = (match: RegExpExecArray | null) => match?.slice(1).map(decodeURIComponent);
  const seed = req.method === 'POST' ? ids(SEED_EVENTS_PATH.exec(url.pathname)) : undefined;
  if (seed) void seedEvent(req, res, seed[0] ?? '');
  const thread = req.method === 'GET' ? ids(ROOM_THREAD_EVENTS.exec(url.pathname)) : undefined;
  const history = thread ? roomEvents.get(thread[0] ?? '') : undefined;
  if (history?.length) sendJson(res, STATUS_OK, historyBody(history, url));
  return Boolean(seed ?? history?.length);
}

export function handleRooms(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  defaultAgentId?: string,
): boolean {
  if (handlePauses(req, res, url) || seedLeadless(req, res, url)) return true;
  if (seedSolo(req, res, url)) return true;
  const [, roomPart, agentPart] = MEMBER_PATH.exec(url.pathname) ?? [];
  const memberIds =
    roomPart && agentPart ? [roomPart, agentPart].map(decodeURIComponent) : undefined;
  if (memberIds && (req.method === 'PUT' || req.method === 'DELETE')) {
    void handleMember(req, res, memberIds, defaultAgentId);
    return true;
  }
  const one = ROOM_PATH.exec(url.pathname);
  const id = one ? decodeURIComponent(one[1] as string) : undefined;
  if (url.pathname !== '/v1/rooms' && !one) return false;
  if (req.method === 'GET') handleRead(res, url, id);
  else if (req.method === 'DELETE' && id) handleDelete(res, id);
  else if ((req.method === 'POST' && !id) || (req.method === 'PATCH' && id)) {
    void handleWrite(req, res, id, defaultAgentId);
  } else sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  return true;
}
