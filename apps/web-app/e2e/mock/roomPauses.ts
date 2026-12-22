import type { ServerResponse } from 'node:http';
import { STATUS_CONFLICT, STATUS_NOT_FOUND, STATUS_OK, sendJson } from './http.js';

export interface RoomEvent {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  occurred_at?: string;
}

export interface PausableRoom {
  id: string;
  archived_at: string | null;
  members: { agent_id: string }[];
}

interface RoomPause {
  id: string;
  correlationId: string;
}

const RESUMED = 'room.pause_resumed';
const PAUSES_PATH = /^\/v1\/rooms\/([^/]+)\/pauses$/;
const RESUME_PATH = /^\/v1\/rooms\/([^/]+)\/pauses\/([^/]+)\/resume$/;
const PAUSE_ID_PREFIX = '01JZZZZZZZZZZZZZZZZZZZZ';
const PAUSE_ID_DIGITS = 3;
let pauses = 0;

export function resetRoomPauses(): void {
  pauses = 0;
}

function resumedIn(events: RoomEvent[], correlationId: string): boolean {
  return events.some((e) => e.type === RESUMED && e.payload.correlationId === correlationId);
}

export function activePauseOf(events: RoomEvent[]): RoomPause | null {
  const open = events
    .filter((e) => e.type === 'room.paused' && !resumedIn(events, e.id))
    .sort((a, b) => b.id.localeCompare(a.id))[0];
  return open ? { id: open.id, correlationId: open.id } : null;
}

function hopHeld(events: RoomEvent[], correlationId: string): string[] {
  return events
    .filter(
      (e) =>
        e.type === 'agent.message.dropped' &&
        (e.payload.reason === 'hop_limit' || e.payload.reason === 'wake_limit'),
    )
    .filter((e) => e.payload.correlationId === correlationId)
    .flatMap((e) => [e.payload.recipientAgentId, ...((e.payload.heldAgentIds as unknown[]) ?? [])])
    .filter((id): id is string => typeof id === 'string' && id !== '');
}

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

export interface PauseStore {
  room: (id: string) => PausableRoom | undefined;
  history: (id: string) => RoomEvent[];
}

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
