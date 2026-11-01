import type { ApiEvent } from '../api';
import type { ChatState, Turn } from './chatTypes';

/** Stream and history event type of a message the user sent. */
export const TYPE_MESSAGE_RECEIVED = 'message.received';

function field(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

/**
 * Applies the user's own message, as history or another tab delivers it. The optimistic turn of a
 * message sent here is confirmed in place, so the stream's echo never shows it twice.
 * @param state - current state.
 * @param event - the message.received event.
 * @param threadId - the thread the conversation shows.
 * @returns the next state.
 */
export function applyUserMessage(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  const body = field(event.payload, 'text');
  if (field(event.payload, 'threadId') !== threadId || body === '') return state;
  const mine = state.turns.findIndex(
    (turn) => turn.role === 'user' && turn.confirmed !== true && turn.text === body,
  );
  if (mine !== -1) {
    const at = event.occurred_at;
    const confirm = (turn: Turn): Turn => ({ ...turn, confirmed: true, ...(at ? { at } : {}) });
    const turns = state.turns.map((turn, i) => (i === mine ? confirm(turn) : turn));
    return { ...state, turns };
  }
  const turn: Turn = { id: `user-event-${event.id}`, role: 'user', text: body, confirmed: true };
  if (event.occurred_at) turn.at = event.occurred_at;
  return { ...state, turns: [...state.turns, turn] };
}
