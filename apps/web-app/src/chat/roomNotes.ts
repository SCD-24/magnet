import type { ApiEvent } from '../api';
import type { ChatState, Turn } from './chatTypes';

export const TYPE_ROOM_WAKE_CAPPED = 'room.wake_capped';
export const TYPE_ROOM_MENTION_IGNORED = 'room.mention_ignored';
export const TYPE_ROOM_NO_TARGET = 'room.no_target';
export const TYPE_ROOM_LEAD_CHANGED = 'room.lead_changed';
const NOTE_PREFIX = 'dropped-note-';

type NoteKind =
  typeof TYPE_ROOM_WAKE_CAPPED | typeof TYPE_ROOM_MENTION_IGNORED | typeof TYPE_ROOM_NO_TARGET;

const NOTE_TEXT: Record<NoteKind, string> = {
  [TYPE_ROOM_WAKE_CAPPED]: 'Some members were not woken',
  [TYPE_ROOM_MENTION_IGNORED]: 'A mention was ignored',
  [TYPE_ROOM_NO_TARGET]: 'No one was woken',
};

function noteKind(type: string): NoteKind {
  if (type === TYPE_ROOM_WAKE_CAPPED || type === TYPE_ROOM_NO_TARGET) return type;
  return TYPE_ROOM_MENTION_IGNORED;
}

function text(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function strings(payload: Record<string, unknown>, key: string): string[] {
  const value = payload[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

export function applyRoomNote(state: ChatState, event: ApiEvent, roomId: string): ChatState {
  const { payload } = event;
  if (text(payload, 'roomId') !== roomId) return state;
  const kind = noteKind(event.type);
  if (kind === TYPE_ROOM_MENTION_IGNORED && text(payload, 'agentId') === '') return state;
  const capped = kind === TYPE_ROOM_WAKE_CAPPED;
  const turn: Turn = {
    id: `${NOTE_PREFIX}${event.id}`,
    role: 'note',
    text: NOTE_TEXT[kind],
    roomEvent: kind,
  };
  if (capped) {
    turn.droppedAgentIds = strings(payload, 'droppedAgentIds');
    turn.limit = typeof payload.limit === 'number' ? payload.limit : undefined;
  } else if (kind === TYPE_ROOM_MENTION_IGNORED) {
    turn.handle = text(payload, 'handle');
  }
  if (event.occurred_at) turn.at = event.occurred_at;
  return { ...state, turns: [...state.turns, turn] };
}

export function applyLeadChanged(state: ChatState, event: ApiEvent, roomId: string): ChatState {
  const { payload } = event;
  if (text(payload, 'roomId') !== roomId) return state;
  const leadAgentId = text(payload, 'leadAgentId') || null;
  const turn: Turn = {
    id: `${NOTE_PREFIX}${event.id}`,
    role: 'note',
    text: leadAgentId ? 'The lead changed' : 'The room has no lead',
    roomEvent: TYPE_ROOM_LEAD_CHANGED,
    leadAgentId,
  };
  if (event.occurred_at) turn.at = event.occurred_at;
  return { ...state, turns: [...state.turns, turn] };
}

type ApplyEvent = (state: ChatState, event: ApiEvent, threadId: string) => ChatState;

export const ROOM_NOTE_EVENTS: ReadonlyMap<string, ApplyEvent> = new Map([
  [TYPE_ROOM_LEAD_CHANGED, applyLeadChanged],
]);
