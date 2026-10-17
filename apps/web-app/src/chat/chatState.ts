import type { ApiEvent } from '../api';

const TYPE_AGENT_REPLY = 'agent.reply';
const TYPE_TASK_CREATED = 'task.created';
const TYPE_TASK_FAILED = 'task.failed';
const TYPE_TASK_COMPLETED = 'task.completed';
const NO_REASON = 'no reason was given';
const SEND_ERROR_PREFIX = 'send-error-';
const TASK_ERROR_PREFIX = 'task-error-';

/** One rendered turn of the thread. */
export interface Turn {
  id: string;
  /** 'error' turns carry the reason a send or a task failed. */
  role: 'user' | 'agent' | 'error';
  text: string;
  agentId?: string;
  /** ISO time the agent replied, taken from the reply event when it carries one. */
  at?: string;
}

/** State of one conversation. */
export interface ChatState {
  turns: Turn[];
  /** Task ids of this thread that have been created and not yet finished. */
  pending: string[];
  /** Count of sends still awaiting their task.created. */
  awaiting: number;
  /** Derived: pending is non-empty or a send awaits its task. */
  working: boolean;
  /** Ids of every event already applied. */
  seen: string[];
  /** Finished tasks (value: failure reason or null), kept for events arriving out of order. */
  closed: Record<string, string | null>;
}

/** Actions accepted by chatReducer. */
export type ChatAction =
  | { type: 'sent'; turn: Turn }
  | { type: 'sendFailed'; message: string }
  | { type: 'event'; event: ApiEvent; threadId: string };

/** Empty conversation. */
export const initialChatState: ChatState = {
  turns: [],
  pending: [],
  awaiting: 0,
  working: false,
  seen: [],
  closed: {},
};

function text(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function settle(state: ChatState): ChatState {
  return { ...state, working: state.pending.length > 0 || state.awaiting > 0 };
}

function withTaskError(turns: Turn[], taskId: string, reason: string): Turn[] {
  const id = `${TASK_ERROR_PREFIX}${taskId}`;
  if (turns.some((turn) => turn.id === id)) return turns;
  return [...turns, { id, role: 'error', text: `Error: ${reason}` }];
}

function closeTask(state: ChatState, taskId: string, failure: string | null): ChatState {
  if (!taskId) return state;
  const known = state.pending.includes(taskId);
  const closed = { ...state.closed, [taskId]: failure ?? state.closed[taskId] ?? null };
  const pending = state.pending.filter((id) => id !== taskId);
  const turns =
    known && failure !== null ? withTaskError(state.turns, taskId, failure) : state.turns;
  return settle({ ...state, closed, pending, turns });
}

function applyReply(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  const { payload } = event;
  if (text(payload, 'threadId') !== threadId) return state;
  const body = text(payload, 'text');
  const turn: Turn = { id: event.id, role: 'agent', text: body, agentId: text(payload, 'agentId') };
  if (event.occurred_at) turn.at = event.occurred_at;
  const next = body ? { ...state, turns: [...state.turns, turn] } : state;
  return closeTask(next, text(payload, 'taskId'), null);
}

function applyTaskCreated(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  const taskId = text(event.payload, 'taskId');
  if (text(event.payload, 'threadId') !== threadId || !taskId) return state;
  const early = state.closed[taskId];
  const pending = taskId in state.closed ? state.pending : [...state.pending, taskId];
  const turns = typeof early === 'string' ? withTaskError(state.turns, taskId, early) : state.turns;
  const awaiting = Math.max(0, state.awaiting - 1);
  return settle({ ...state, awaiting, pending, turns });
}

function otherThread(event: ApiEvent, threadId: string): boolean {
  const own = text(event.payload, 'threadId');
  return own !== '' && own !== threadId;
}

function applyEvent(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  const taskId = text(event.payload, 'taskId');
  switch (event.type) {
    case TYPE_AGENT_REPLY:
      return applyReply(state, event, threadId);
    case TYPE_TASK_CREATED:
      return applyTaskCreated(state, event, threadId);
    case TYPE_TASK_FAILED:
      if (otherThread(event, threadId)) return state;
      return closeTask(state, taskId, text(event.payload, 'error') || NO_REASON);
    case TYPE_TASK_COMPLETED:
      return otherThread(event, threadId) ? state : closeTask(state, taskId, null);
    default:
      return state;
  }
}

function applyOnce(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  if (event.type.startsWith('approval.')) return state;
  if (state.seen.includes(event.id)) return state;
  return applyEvent({ ...state, seen: [...state.seen, event.id] }, event, threadId);
}

function failSend(state: ChatState, message: string): ChatState {
  const id = `${SEND_ERROR_PREFIX}${String(state.turns.length)}`;
  const turn: Turn = { id, role: 'error', text: `Error: ${message}` };
  const awaiting = Math.max(0, state.awaiting - 1);
  return settle({ ...state, awaiting, turns: [...state.turns, turn] });
}

/**
 * Reducer of a conversation: optimistic user turns, streamed replies and per-task failures.
 * @param state - current state.
 * @param action - what happened.
 * @returns the next state.
 */
export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'sent':
      return settle({
        ...state,
        turns: [...state.turns, action.turn],
        awaiting: state.awaiting + 1,
      });
    case 'sendFailed':
      return failSend(state, action.message);
    case 'event':
      return applyOnce(state, action.event, action.threadId);
  }
}
