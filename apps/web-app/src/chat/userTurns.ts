import type { ApiEvent, AttachmentRef } from '../api';
import type { ChatState, Turn } from './chatTypes';

/** Stream and history event type of a message the user sent. */
export const TYPE_MESSAGE_RECEIVED = 'message.received';

function field(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function isAttachmentRef(value: unknown): value is AttachmentRef {
  if (typeof value !== 'object' || value === null) return false;
  const ref = value as Record<string, unknown>;
  const texts = [ref.path, ref.sha256, ref.name, ref.mediaType];
  return (
    texts.every((text) => typeof text === 'string') &&
    typeof ref.version === 'number' &&
    typeof ref.size === 'number'
  );
}

function attachmentsOf(payload: Record<string, unknown>): AttachmentRef[] {
  const value = payload.attachments;
  return Array.isArray(value) ? value.filter(isAttachmentRef) : [];
}

/** Paths are unique per upload, so path and version name a file exactly. */
function sameFiles(turn: Turn, files: AttachmentRef[]): boolean {
  const mine = turn.attachments ?? [];
  return (
    mine.length === files.length &&
    mine.every((ref, i) => ref.path === files[i]?.path && ref.version === files[i]?.version)
  );
}

/**
 * Applies the user's own message, as history or another tab delivers it. The optimistic turn of a
 * message sent here is confirmed in place, so the stream's echo never shows it twice: it is the
 * oldest unconfirmed turn with the same text and files, so identical messages each keep a turn.
 * @param state - current state.
 * @param event - the message.received event.
 * @param threadId - the thread the conversation shows.
 * @returns the next state.
 */
export function applyUserMessage(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  const body = field(event.payload, 'text');
  const files = attachmentsOf(event.payload);
  if (field(event.payload, 'threadId') !== threadId) return state;
  if (body === '' && files.length === 0) return state;
  const mine = state.turns.findIndex(
    (turn) =>
      turn.role === 'user' &&
      turn.confirmed !== true &&
      turn.text === body &&
      sameFiles(turn, files),
  );
  if (mine !== -1) {
    const at = event.occurred_at;
    const confirm = (turn: Turn): Turn => ({ ...turn, confirmed: true, ...(at ? { at } : {}) });
    const turns = state.turns.map((turn, i) => (i === mine ? confirm(turn) : turn));
    return { ...state, turns };
  }
  const turn: Turn = { id: `user-event-${event.id}`, role: 'user', text: body, confirmed: true };
  if (files.length > 0) turn.attachments = files;
  if (event.occurred_at) turn.at = event.occurred_at;
  return { ...state, turns: [...state.turns, turn] };
}
