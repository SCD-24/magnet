import type { ApiEvent, ThreadItem } from '../api';
import { isAgentMessageItem } from '../threadItem';
import type { AgentMessageItem } from '@magnet/api-contract';
import { messageKind, type MessageKind } from './actionVerb';

const TYPE_AGENT_REPLY = 'agent.reply';
const TYPE_TASK_CREATED = 'task.created';
const TYPE_TASK_FAILED = 'task.failed';
const TYPE_TASK_COMPLETED = 'task.completed';
const TYPE_AGENT_MESSAGE = 'agent_message';
const TYPE_DROPPED = 'agent.message.dropped';
const TYPE_ROOM_WAKE_CAPPED = 'room.wake_capped';
const TYPE_ROOM_MENTION_IGNORED = 'room.mention_ignored';
const NOTE_PREFIX = 'dropped-note-';
const NO_REASON = 'no reason was given';
const SEND_ERROR_PREFIX = 'send-error-';
const TASK_ERROR_PREFIX = 'task-error-';

/** Why the loop guard refused or dropped an agent message (mirrors AGENT_MESSAGE_DROP_REASONS). */
export type DropReason = 'hop_limit' | 'wake_limit' | 'fanout_limit' | 'rate_limit';

/** Copy of the note each drop reason shows in the sender's thread. */
export const DROP_NOTE_TEXT: Record<DropReason, string> = {
  hop_limit: 'Stopped: too many hand-offs in a row',
  wake_limit: 'Stopped: too many agents woken in this conversation',
  fanout_limit: 'Stopped: this task sent too many messages',
  rate_limit: 'Stopped: hourly agent message limit reached',
};

/** Copy of the note for a drop reason this client does not know. */
export const DROP_NOTE_FALLBACK = 'Stopped: a message to another agent was not delivered';

/** One rendered turn of the thread. */
export interface Turn {
  id: string;
  /**
   * 'error' turns carry the reason a send or a task failed; 'agent-message' turns are
   * agent-to-agent messages (their text is untrusted and must render as plain text); 'note'
   * turns are muted loop-guard lines for a message that was refused or dropped.
   */
  role: 'user' | 'agent' | 'error' | 'agent-message' | 'note';
  text: string;
  agentId?: string;
  /** Sender of an 'agent-message' turn. */
  senderAgentId?: string;
  /** Recipient of an 'agent-message' turn. */
  recipientAgentId?: string;
  /** Hop count of an 'agent-message' turn. */
  hop?: number;
  /** Correlation id shared by every message of one delegation chain ('agent-message' turns). */
  correlationId?: string;
  /** Thread the 'agent-message' turn belongs to. */
  threadId?: string;
  /** Delegation or handoff, derived from the hop of an 'agent-message' turn. */
  kind?: MessageKind;
  /** ISO time the agent replied, taken from the reply event when it carries one. */
  at?: string;
  /** Reason of a 'note' turn, as the agent.message.dropped event carries it. */
  reason?: string;
  /** Room 'note' turns: the event type, which selects the wording. */
  roomEvent?: typeof TYPE_ROOM_WAKE_CAPPED | typeof TYPE_ROOM_MENTION_IGNORED;
  /** room.wake_capped notes: members that were addressed but not woken. */
  droppedAgentIds?: string[];
  /** room.wake_capped notes: how many members one message may wake. */
  limit?: number;
  /** room.mention_ignored notes: the mentioned handle that is not a member. */
  handle?: string;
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
  /** Ids of every task created in this thread, finished or not. */
  tasks: string[];
  /** Ids of every event already applied. */
  seen: string[];
  /** Finished tasks (value: failure reason or null), kept for events arriving out of order. */
  closed: Record<string, string | null>;
}

/** Actions accepted by chatReducer. */
export type ChatAction =
  | {
      type: 'sent';
      turn: Turn;
      /** Rooms: no task is certain to start, so do not show 'working'. */ quiet?: boolean;
    }
  | { type: 'sendFailed'; message: string }
  | { type: 'event'; event: ThreadItem; threadId: string };

/** Empty conversation. */
export const initialChatState: ChatState = {
  turns: [],
  pending: [],
  awaiting: 0,
  working: false,
  tasks: [],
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
  const tasks = state.tasks.includes(taskId) ? state.tasks : [...state.tasks, taskId];
  return settle({ ...state, awaiting, pending, turns, tasks });
}

/**
 * A dropped-message note in the sender's thread: shown when the event's payload names this
 * thread or the sender's task, which this thread created.
 */
function applyDropped(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  const { payload } = event;
  const own = text(payload, 'threadId');
  const taskId = text(payload, 'senderTaskId') || (event.task_id ?? '');
  if (own !== threadId && !(own === '' && taskId !== '' && state.tasks.includes(taskId))) {
    return state;
  }
  const reason = text(payload, 'reason');
  const body = Object.keys(DROP_NOTE_TEXT).includes(reason)
    ? DROP_NOTE_TEXT[reason as DropReason]
    : DROP_NOTE_FALLBACK;
  const turn: Turn = { id: `${NOTE_PREFIX}${event.id}`, role: 'note', text: body, reason };
  if (event.occurred_at) turn.at = event.occurred_at;
  return { ...state, turns: [...state.turns, turn] };
}

function strings(payload: Record<string, unknown>, key: string): string[] {
  const value = payload[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

/** A system note in a room: a mention that woke nobody, or members left asleep by the wake cap. */
function applyRoomNote(state: ChatState, event: ApiEvent, roomId: string): ChatState {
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
    case TYPE_DROPPED:
      return applyDropped(state, event, threadId);
    case TYPE_ROOM_WAKE_CAPPED:
    case TYPE_ROOM_MENTION_IGNORED:
      return applyRoomNote(state, event, threadId);
    case TYPE_TASK_FAILED:
      if (otherThread(event, threadId)) return state;
      return closeTask(state, taskId, text(event.payload, 'error') || NO_REASON);
    case TYPE_TASK_COMPLETED:
      return otherThread(event, threadId) ? state : closeTask(state, taskId, null);
    default:
      return state;
  }
}

/** Inserts an agent message before the first later one, so messages sort by id (a ULID). */
function insertByMessageId(turns: Turn[], turn: Turn): Turn[] {
  const later = turns.findIndex((other) => other.role === 'agent-message' && other.id > turn.id);
  if (later === -1) return [...turns, turn];
  return [...turns.slice(0, later), turn, ...turns.slice(later)];
}

function applyAgentMessage(state: ChatState, item: AgentMessageItem, threadId: string): ChatState {
  if (item.thread_id !== threadId || state.seen.includes(item.id)) return state;
  const turn: Turn = {
    id: item.id,
    role: 'agent-message',
    text: item.text,
    senderAgentId: item.sender_agent_id,
    recipientAgentId: item.recipient_agent_id,
    hop: item.hop,
    correlationId: item.correlation_id,
    threadId: item.thread_id,
    kind: messageKind(item.hop),
    at: item.created_at,
  };
  return { ...state, seen: [...state.seen, item.id], turns: insertByMessageId(state.turns, turn) };
}

function applyOnce(state: ChatState, event: ThreadItem, threadId: string): ChatState {
  if (isAgentMessageItem(event)) return applyAgentMessage(state, event, threadId);
  if (event.type === TYPE_AGENT_MESSAGE) return state;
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
        awaiting: action.quiet ? state.awaiting : state.awaiting + 1,
      });
    case 'sendFailed':
      return failSend(state, action.message);
    case 'event':
      return applyOnce(state, action.event, action.threadId);
  }
}
