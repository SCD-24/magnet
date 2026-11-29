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
/** A room's hop_limit pause was resumed (POST /v1/rooms/:id/pauses/:correlationId/resume). */
const TYPE_ROOM_PAUSE_RESUMED = 'room.pause_resumed';

function text(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function numeric(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

/** The non-empty string ids a payload lists under `key`. */
function idList(payload: Record<string, unknown>, key: string): string[] {
  const listed = payload[key];
  return Array.isArray(listed)
    ? listed.filter((id): id is string => typeof id === 'string' && id !== '')
    : [];
}

/** The agents a pause held: the recipient the message was for, plus any other held agents. */
function heldAgents(payload: Record<string, unknown>): string[] {
  const ids = idList(payload, 'heldAgentIds');
  const recipient = text(payload, 'recipientAgentId');
  return [...new Set(recipient === '' ? ids : [recipient, ...ids])];
}

/** Adds the newly held agents to an existing pause note, keeping the note single. */
function mergePause(state: ChatState, id: string, held: string[]): ChatState {
  const turns = state.turns.map((turn) => {
    if (turn.id !== id) return turn;
    const known = turn.droppedAgentIds ?? [];
    const merged = [...new Set([...known, ...held])];
    return merged.length === known.length ? turn : { ...turn, droppedAgentIds: merged };
  });
  return { ...state, turns };
}

/**
 * A dropped-message note in the sender's thread: shown when the event's payload names this
 * thread or the sender's task, which this thread created. A pause (hop or wake limit) shows ONE
 * note per correlation and reason however many events record it. A held wake never creates a task,
 * so a pause settles nothing: a still-running task of a held agent keeps its spinner and timeout.
 */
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

/** The note row for a dropped event: wording by reason, plus the agents a Guard hold or pause names. */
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

/**
 * True for a hop_limit pause note that names its chain, the note a room can resume.
 * @param turn - any turn.
 */
export function isContinuablePause(turn: Turn): boolean {
  return turn.role === 'note' && turn.reason === 'hop_limit' && Boolean(turn.correlationId);
}

/**
 * The pause note once resumed; a note already resumed keeps the agents it named as skipped.
 * @param turn - a continuable pause note.
 * @param skipped - held agents that had left the room.
 */
export function resumedTurn(turn: Turn, skipped: string[]): Turn {
  if (turn.resumed) return turn;
  return { ...turn, resumed: true, skippedAgentIds: skipped };
}

/**
 * Marks this thread's hop_limit pause note of the event's correlation resumed (live or from
 * history), with the held agents the resume skipped because they had left the room.
 */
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

/** The reducers of the loop-guard events (dropped messages and resumed pauses), by event type. */
export const PAUSE_EVENTS: ReadonlyMap<string, ApplyEvent> = new Map([
  [TYPE_DROPPED, applyDropped],
  [TYPE_ROOM_PAUSE_RESUMED, applyPauseResumed],
]);
