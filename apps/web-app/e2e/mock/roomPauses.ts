import type { ServerResponse } from 'node:http';
import { STATUS_CONFLICT, STATUS_NOT_FOUND, STATUS_OK, sendJson } from './http.js';

/** One event of a room thread's history, as GET /v1/threads/:id/events serves it. */
export interface RoomEvent {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  occurred_at?: string;
}

/** What the pause routes read of a room. */
export interface PausableRoom {
  id: string;
  archived_at: string | null;
  members: { agent_id: string }[];
}

/** A user pause, as POST /v1/rooms/:id/pauses and GET /v1/rooms/:id carry it. */
interface RoomPause {
  id: string;
  correlationId: string;
}

const RESUMED = 'room.pause_resumed';
const PAUSES_PATH = /^\/v1\/rooms\/([^/]+)\/pauses$/;
const RESUME_PATH = /^\/v1\/rooms\/([^/]+)\/pauses\/([^/]+)\/resume$/;
/** Pause ids are ULIDs, as the contract's RoomPause requires: a fixed prefix and a counter. */
const PAUSE_ID_PREFIX = '01JZZZZZZZZZZZZZZZZZZZZ';
const PAUSE_ID_DIGITS = 3;
let pauses = 0;

/** Starts the pause ids again (the mock's reset). */
export function resetRoomPauses(): void {
  pauses = 0;
}

function resumedIn(events: RoomEvent[], correlationId: string): boolean {
  return events.some((e) => e.type === RESUMED && e.payload.correlationId === correlationId);
}

/**
 * The user pause in force, like the Platform: the newest room.paused with no room.pause_resumed.
 * @param events - the room thread's history.
 */
export function activePauseOf(events: RoomEvent[]): RoomPause | null {
  const open = events
    .filter((e) => e.type === 'room.paused' && !resumedIn(events, e.id))
    .sort((a, b) => b.id.localeCompare(a.id))[0];
  return open ? { id: open.id, correlationId: open.id } : null;
}

/** The agents the hop_limit drops of one chain held: each recipient plus its heldAgentIds. */
function hopHeld(events: RoomEvent[], correlationId: string): string[] {
  return events
    .filter((e) => e.type === 'agent.message.dropped' && e.payload.reason === 'hop_limit')
    .filter((e) => e.payload.correlationId === correlationId)
    .flatMap((e) => [e.payload.recipientAgentId, ...((e.payload.heldAgentIds as unknown[]) ?? [])])
    .filter((id): id is string => typeof id === 'string' && id !== '');
}

/** The agents a pause held (null for no such pause): a user pause's wake_held, else hop_limit drops. */
function heldBy(events: RoomEvent[], correlationId: string): string[] | null {
  if (events.some((e) => e.type === 'room.paused' && e.id === correlationId)) {
    const held = events.filter(
      (e) => e.type === 'room.wake_held' && e.payload.pauseId === correlationId,
    );
    return [...new Set(held.map((e) => String(e.payload.agentId)))];
  }
  const held = hopHeld(events, correlationId);
  return held.length === 0 ? null : [...new Set(held)];
}

/** Resumes a user or hop_limit pause like the Platform: once, appending room.pause_resumed. */
function resumePause(res: ServerResponse, room: PausableRoom, events: RoomEvent[], id: string) {
  const held = heldBy(events, id);
  if (held === null) return sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  if (resumedIn(events, id)) {
    const body = { resumedAgentIds: [], skippedAgentIds: [], alreadyResumed: true };
    return sendJson(res, STATUS_OK, body);
  }
  const inRoom = (agent: string) => room.members.some((m) => m.agent_id === agent);
  const resumedAgentIds = held.filter(inRoom);
  const skippedAgentIds = held.filter((agent) => !inRoom(agent));
  const roomId = room.id;
  const payload = { roomId, threadId: roomId, correlationId: id, resumedAgentIds, skippedAgentIds };
  events.push({ id: `e2e-z-resumed-${id}`, type: RESUMED, payload });
  sendJson(res, STATUS_OK, { resumedAgentIds, skippedAgentIds, alreadyResumed: false });
}

/** Pauses a room like the Platform: once (a paused room answers its pause), never when archived. */
function pauseRoom(res: ServerResponse, room: PausableRoom, events: RoomEvent[]): void {
  if (room.archived_at !== null) {
    return sendJson(res, STATUS_CONFLICT, { code: 'room_archived', message: 'room is archived' });
  }
  const open = activePauseOf(events);
  if (open) return sendJson(res, STATUS_OK, { pause: open, alreadyPaused: true });
  pauses += 1;
  const id = `${PAUSE_ID_PREFIX}${String(pauses).padStart(PAUSE_ID_DIGITS, '0')}`;
  const payload = { roomId: room.id, threadId: room.id, correlationId: id, source: 'user' };
  events.push({ id, type: 'room.paused', payload, occurred_at: new Date().toISOString() });
  sendJson(res, STATUS_OK, { pause: { id, correlationId: id }, alreadyPaused: false });
}

/** Where the pause routes find a room and its thread's history. */
export interface PauseStore {
  room: (id: string) => PausableRoom | undefined;
  history: (id: string) => RoomEvent[];
}

/**
 * POST /v1/rooms/:id/pauses (409 `room_archived`) and POST /v1/rooms/:id/pauses/:correlationId/resume
 * of a user or hop_limit pause, both 404 for an unknown room.
 * @param method - request method.
 * @param path - request path.
 * @param res - the response.
 * @param store - the rooms and their histories.
 * @returns true when the route was a pause route.
 */
export function handlePauseRoutes(
  method: string | undefined,
  path: string,
  res: ServerResponse,
  store: PauseStore,
): boolean {
  const match = method === 'POST' ? (PAUSES_PATH.exec(path) ?? RESUME_PATH.exec(path)) : null;
  if (!match) return false;
  const [roomId = '', correlationId] = match.slice(1).map(decodeURIComponent);
  const room = store.room(roomId);
  if (!room) sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  else if (correlationId === undefined) pauseRoom(res, room, store.history(roomId));
  else resumePause(res, room, store.history(roomId), correlationId);
  return true;
}
