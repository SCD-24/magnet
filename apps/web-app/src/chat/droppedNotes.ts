import type { ApiEvent } from '../api';
import {
  DROP_NOTE_FALLBACK,
  dropNoteText,
  isDropReason,
  isGuardReason,
  type ChatState,
  type Turn,
} from './chatTypes';

const NOTE_PREFIX = 'dropped-note-';

function text(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function numeric(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

/**
 * A dropped-message note in the sender's thread: shown when the event's payload names this
 * thread or the sender's task, which this thread created.
 */
export function applyDropped(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  const { payload } = event;
  const own = text(payload, 'threadId');
  const taskId = text(payload, 'senderTaskId') || (event.task_id ?? '');
  if (own !== threadId && !(own === '' && taskId !== '' && state.tasks.includes(taskId))) {
    return state;
  }
  const reason = text(payload, 'reason');
  const body = isDropReason(reason)
    ? dropNoteText(reason, numeric(payload['limit']))
    : DROP_NOTE_FALLBACK;
  const turn: Turn = { id: `${NOTE_PREFIX}${event.id}`, role: 'note', text: body, reason };
  if (isGuardReason(reason)) {
    const sender = text(payload, 'senderAgentId');
    const recipient = text(payload, 'recipientAgentId');
    if (sender !== '') turn.senderAgentId = sender;
    if (recipient !== '') turn.recipientAgentId = recipient;
  }
  if (event.occurred_at) turn.at = event.occurred_at;
  return { ...state, turns: [...state.turns, turn] };
}
