import type { ApiEvent } from '../api';
import {
  DROP_NOTE_FALLBACK,
  dropNoteText,
  isDropReason,
  isPauseReason,
  pauseLimit,
  type ChatState,
  type Turn,
} from './chatTypes';
import { namesBothAgents } from './workItemNote';

const NOTE_PREFIX = 'dropped-note-';

const TYPE_DROPPED = 'agent.message.dropped';
const TYPE_ROOM_PAUSE_RESUMED = 'room.pause_resumed';
const TYPE_ROOM_PAUSED = 'room.paused';
const TYPE_ROOM_WAKE_HELD = 'room.wake_held';

export const USER_PAUSE_REASON = 'user_pause';
export const PAUSE_EFFECT_TEXT =
  'Running work finishes and may still ask for approval; new messages wait until /resume.';
export const USER_PAUSE_TEXT = `Room paused. ${PAUSE_EFFECT_TEXT}`;

function text(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function numeric(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function idList(payload: Record<string, unknown>, key: string): string[] {
  const listed = payload[key];
  return Array.isArray(listed)
    ? listed.filter((id): id is string => typeof id === 'string' && id !== '')
    : [];
}

function heldAgents(payload: Record<string, unknown>): string[] {
  const ids = idList(payload, 'heldAgentIds');
  const recipient = text(payload, 'recipientAgentId');
  return [...new Set(recipient === '' ? ids : [recipient, ...ids])];
}

function mergePause(state: ChatState, id: string, held: string[]): ChatState {
  const turns = state.turns.map((turn) => {
    if (turn.id !== id) return turn;
    const known = turn.droppedAgentIds ?? [];
    const merged = [...new Set([...known, ...held])];
    return merged.length === known.length ? turn : { ...turn, droppedAgentIds: merged };
  });
  return { ...state, turns };
}

export function applyDropped(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  const { payload } = event;
  const own = text(payload, 'threadId');
  const taskId = text(payload, 'senderTaskId') || (event.task_id ?? '');
  if (own !== threadId && !(own === '' && taskId !== '' && state.tasks.includes(taskId))) {
    return state;
  }
  const reason = text(payload, 'reason');
  const pause = isPauseReason(reason);
  const correlationId = text(payload, 'correlationId');
  const held = pause ? heldAgents(payload) : [];
  const id =
    pause && correlationId !== ''
      ? `${NOTE_PREFIX}pause-${correlationId}-${reason}`
      : `${NOTE_PREFIX}${event.id}`;
  if (state.turns.some((turn) => turn.id === id)) return mergePause(state, id, held);
  return { ...state, turns: [...state.turns, noteTurn(id, event, held)] };
}

function noteTurn(id: string, event: ApiEvent, held: string[]): Turn {
  const { payload } = event;
  const reason = text(payload, 'reason');
  const body = isDropReason(reason)
    ? dropNoteText(reason, numeric(payload['limit']))
    : DROP_NOTE_FALLBACK;
  const turn: Turn = { id, role: 'note', text: body, reason };
  if (held.length > 0) turn.droppedAgentIds = held;
  if (reason === 'hop_limit' || reason === 'wake_limit') {
    turn.limit = pauseLimit(reason, numeric(payload['limit']));
  }
  if (namesBothAgents(reason)) {
    const sender = text(payload, 'senderAgentId');
    const recipient = text(payload, 'recipientAgentId');
    if (sender !== '') turn.senderAgentId = sender;
    if (recipient !== '') turn.recipientAgentId = recipient;
    const workItemId = text(payload, 'workItemId');
    if (workItemId !== '') turn.workItemId = workItemId;
  }
  const correlationId = text(payload, 'correlationId');
  if (isPauseReason(reason) && correlationId !== '') turn.correlationId = correlationId;
  if (event.occurred_at) turn.at = event.occurred_at;
  return turn;
}

export function isContinuablePause(turn: Turn): boolean {
  const resumable = turn.reason === 'hop_limit' || turn.reason === USER_PAUSE_REASON;
  return turn.role === 'note' && resumable && Boolean(turn.correlationId);
}

export function isPauseNote(turn: Turn | undefined): boolean {
  if (turn?.role !== 'note') return false;
  return isPauseReason(turn.reason) || turn.reason === USER_PAUSE_REASON;
}

function withUserPause(
  state: ChatState,
  correlationId: string,
  held: string[],
  at?: string,
): ChatState {
  const id = `${NOTE_PREFIX}user-${correlationId}`;
  if (state.turns.some((turn) => turn.id === id)) return mergePause(state, id, held);
  const turn: Turn = { id, role: 'note', text: USER_PAUSE_TEXT, reason: USER_PAUSE_REASON };
  turn.correlationId = correlationId;
  if (held.length > 0) turn.droppedAgentIds = held;
  if (at) turn.at = at;
  return { ...state, turns: [...state.turns, turn] };
}

export function applyRoomPaused(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  const correlationId = text(event.payload, 'correlationId');
  if (text(event.payload, 'threadId') !== threadId || correlationId === '') return state;
  return withUserPause(state, correlationId, [], event.occurred_at);
}

export function applyWakeHeld(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  const pauseId = text(event.payload, 'pauseId');
  if (text(event.payload, 'roomId') !== threadId || pauseId === '') return state;
  const agentId = text(event.payload, 'agentId');
  return withUserPause(state, pauseId, agentId === '' ? [] : [agentId], event.occurred_at);
}

export function resumedTurn(turn: Turn, skipped: string[]): Turn {
  if (turn.resumed) return turn;
  return { ...turn, resumed: true, skippedAgentIds: skipped };
}

export function applyPauseResumed(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  const { payload } = event;
  const correlationId = text(payload, 'correlationId');
  if (text(payload, 'threadId') !== threadId || correlationId === '') return state;
  const skipped = idList(payload, 'skippedAgentIds');
  const turns = state.turns.map((turn) =>
    isContinuablePause(turn) && turn.correlationId === correlationId
      ? resumedTurn(turn, skipped)
      : turn,
  );
  return { ...state, turns };
}

type ApplyEvent = (state: ChatState, event: ApiEvent, threadId: string) => ChatState;

export const PAUSE_EVENTS: ReadonlyMap<string, ApplyEvent> = new Map([
  [TYPE_DROPPED, applyDropped],
  [TYPE_ROOM_PAUSED, applyRoomPaused],
  [TYPE_ROOM_WAKE_HELD, applyWakeHeld],
  [TYPE_ROOM_PAUSE_RESUMED, applyPauseResumed],
]);
