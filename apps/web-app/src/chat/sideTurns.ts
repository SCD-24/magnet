import type { ApiEvent, ThreadItem } from '../api';
import { isAgentMessageItem } from '../threadItem';
import type { ChatState, Turn } from './chatTypes';
import { restartNote, TYPE_COMPUTER_RESTARTED } from './computerRestartNote';
import { chatWithSubAgents } from './subAgentSignals';
import { TYPE_MESSAGE_RECEIVED } from './userTurns';

export const TYPE_THREAD_COMPACTED = 'thread.compacted';
export const COMPACTED_REASON = 'thread.compacted';
export const COMPACTED_TEXT = 'Earlier messages summarised';
export const COMPACTED_TAINTED_TEXT = 'Earlier messages summarised. Summary based on web content.';

const TYPE_TASK_CREATED = 'task.created';
const TYPE_AGENT_REPLY = 'agent.reply';
const COMPACTED_PREFIX = 'compacted-';
const RESTART_PREFIX = 'computer-restart-';

function str(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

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

function applyCompacted(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  if (str(event.payload, 'threadId') !== threadId) return state;
  const id = `${COMPACTED_PREFIX}${event.id}`;
  const text = event.payload['tainted'] === false ? COMPACTED_TEXT : COMPACTED_TAINTED_TEXT;
  const turn: Turn = { id, role: 'note', text, reason: COMPACTED_REASON };
  return withTurn(state, event, turn);
}

function applyComputerRestart(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  if (str(event.payload, 'threadId') !== threadId) return state;
  const { reason, text } = restartNote(event.payload['kind']);
  const turn: Turn = { id: `${RESTART_PREFIX}${event.id}`, role: 'note', text, reason };
  return withTurn(state, event, turn);
}

function applySideTask(state: ChatState, event: ApiEvent): ChatState {
  const taskId = str(event.payload, 'taskId');
  if (!taskId) return markSeen(state, event);
  const closed = { ...state.closed, [taskId]: state.closed[taskId] ?? null };
  return { ...markSeen(state, event), closed };
}

function applySideReply(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  if (str(event.payload, 'threadId') !== threadId) return state;
  const text = str(event.payload, 'text');
  if (!text) return markSeen(state, event);
  const agentId = str(event.payload, 'agentId');
  return withTurn(state, event, { id: event.id, role: 'agent', side: true, text, agentId });
}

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

export function applyThreadItem(state: ChatState, event: ThreadItem, threadId: string): ChatState {
  const plain = isAgentMessageItem(event) || state.seen.includes(event.id);
  if (plain) return chatWithSubAgents(state, { type: 'event', event, threadId });
  if (event.type === TYPE_THREAD_COMPACTED) return applyCompacted(state, event, threadId);
  if (event.type === TYPE_COMPUTER_RESTARTED) return applyComputerRestart(state, event, threadId);
  if (isSide(event)) return applySide(state, event, threadId);
  return chatWithSubAgents(state, { type: 'event', event, threadId });
}
