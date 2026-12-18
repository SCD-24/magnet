import type { ApiEvent, ThreadItem } from '../api';
import { isAgentMessageItem } from '../threadItem';
import type { ChatState, Turn } from './chatTypes';
import { restartNote, TYPE_COMPUTER_RESTARTED } from './computerRestartNote';
import { chatWithSubAgents } from './subAgentSignals';
import { TYPE_MESSAGE_RECEIVED } from './userTurns';

/** Event a thread's compaction appends once older turns were summarised. */
export const TYPE_THREAD_COMPACTED = 'thread.compacted';
/** Reason of the divider note a compaction leaves in the thread. */
export const COMPACTED_REASON = 'thread.compacted';
/** Copy of that divider. */
export const COMPACTED_TEXT = 'Earlier messages summarised';

const TYPE_TASK_CREATED = 'task.created';
const TYPE_AGENT_REPLY = 'agent.reply';
const COMPACTED_PREFIX = 'compacted-';
const RESTART_PREFIX = 'computer-restart-';

function str(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

/** True for the message, task or reply of a side question: the event carries `side: true`. */
function isSide(event: ApiEvent): boolean {
  return event.payload['side'] === true;
}

function markSeen(state: ChatState, event: ApiEvent): ChatState {
  return { ...state, seen: [...state.seen, event.id] };
}

function withTurn(state: ChatState, event: ApiEvent, turn: Turn): ChatState {
  if (event.occurred_at) turn.at = event.occurred_at;
  return { ...markSeen(state, event), turns: [...state.turns, turn] };
}

/** The divider at the point the thread was compacted. */
function applyCompacted(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  if (str(event.payload, 'threadId') !== threadId) return state;
  const id = `${COMPACTED_PREFIX}${event.id}`;
  const turn: Turn = { id, role: 'note', text: COMPACTED_TEXT, reason: COMPACTED_REASON };
  return withTurn(state, event, turn);
}

/** The note that the user's computer restarted: fixed text chosen by `kind` only. */
function applyComputerRestart(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  if (str(event.payload, 'threadId') !== threadId) return state;
  const { reason, text } = restartNote(event.payload['kind']);
  const turn: Turn = { id: `${RESTART_PREFIX}${event.id}`, role: 'note', text, reason };
  return withTurn(state, event, turn);
}

/** A side task never joins the pending turn: it is closed from the start, so nothing waits on it. */
function applySideTask(state: ChatState, event: ApiEvent): ChatState {
  const taskId = str(event.payload, 'taskId');
  if (!taskId) return markSeen(state, event);
  const closed = { ...state.closed, [taskId]: state.closed[taskId] ?? null };
  return { ...markSeen(state, event), closed };
}

/** The side answer: an agent turn flagged `side`, rendered apart from the thread's replies. */
function applySideReply(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  if (str(event.payload, 'threadId') !== threadId) return state;
  const text = str(event.payload, 'text');
  if (!text) return markSeen(state, event);
  const agentId = str(event.payload, 'agentId');
  return withTurn(state, event, { id: event.id, role: 'agent', side: true, text, agentId });
}

/** The side question goes the usual way (an optimistic turn is confirmed) and is flagged `side`. */
function applySideMessage(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  const next = chatWithSubAgents(state, { type: 'event', event, threadId });
  if (next === state) return state;
  const id = `user-event-${event.id}`;
  const turns = next.turns.map((turn) => (turn.id === id ? { ...turn, side: true } : turn));
  return { ...next, turns };
}

function applySide(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  if (event.type === TYPE_MESSAGE_RECEIVED) return applySideMessage(state, event, threadId);
  if (event.type === TYPE_TASK_CREATED) return applySideTask(state, event);
  if (event.type === TYPE_AGENT_REPLY) return applySideReply(state, event, threadId);
  return chatWithSubAgents(state, { type: 'event', event, threadId });
}

/**
 * Applies one thread item. Side questions (`/btw`) stay apart from the turn: their task never
 * shows as pending and their reply is a side answer; a thread.compacted event leaves a divider
 * and a thread.computer_restarted event leaves a note.
 * Every other item goes to the conversation reducer.
 * @param state - current state.
 * @param event - the item.
 * @param threadId - the thread the conversation shows.
 * @returns the next state.
 */
export function applyThreadItem(state: ChatState, event: ThreadItem, threadId: string): ChatState {
  const plain = isAgentMessageItem(event) || state.seen.includes(event.id);
  if (plain) return chatWithSubAgents(state, { type: 'event', event, threadId });
  if (event.type === TYPE_THREAD_COMPACTED) return applyCompacted(state, event, threadId);
  if (event.type === TYPE_COMPUTER_RESTARTED) return applyComputerRestart(state, event, threadId);
  if (isSide(event)) return applySide(state, event, threadId);
  return chatWithSubAgents(state, { type: 'event', event, threadId });
}
