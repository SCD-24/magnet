import type { ApiEvent } from '../api';
import type { ChatState, Turn } from './chatTypes';

export const TYPE_ROOM_WAKE_CAPPED = 'room.wake_capped';
export const TYPE_ROOM_MENTION_IGNORED = 'room.mention_ignored';
const NOTE_PREFIX = 'dropped-note-';

function text(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function strings(payload: Record<string, unknown>, key: string): string[] {
  const value = payload[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

/**
 * A system note in a room: a mention that woke nobody, or members left asleep by the wake cap.
 * @param state - current state.
 * @param event - the room.wake_capped or room.mention_ignored event.
 * @param roomId - the room the conversation shows.
 * @returns the next state.
 */
export function applyRoomNote(state: ChatState, event: ApiEvent, roomId: string): ChatState {
  const { payload } = event;
  if (text(payload, 'roomId') !== roomId) return state;
  const capped = event.type === TYPE_ROOM_WAKE_CAPPED;
  const turn: Turn = {
    id: `${NOTE_PREFIX}${event.id}`,
    role: 'note',
    text: capped ? 'Some members were not woken' : 'A mention was ignored',
    roomEvent: capped ? TYPE_ROOM_WAKE_CAPPED : TYPE_ROOM_MENTION_IGNORED,
  };
  if (capped) {
    turn.droppedAgentIds = strings(payload, 'droppedAgentIds');
    turn.limit = typeof payload.limit === 'number' ? payload.limit : undefined;
  } else {
    turn.handle = text(payload, 'handle');
  }
  if (event.occurred_at) turn.at = event.occurred_at;
  return { ...state, turns: [...state.turns, turn] };
}
