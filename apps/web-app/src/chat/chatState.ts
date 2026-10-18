import type { ApiEvent, ThreadItem } from '../api';
import { isAgentMessageItem } from '../threadItem';
import type { AgentMessageItem } from '@magnet/api-contract';
import { messageKind } from './actionVerb';
import {
  CANCELLED_REASON,
  DROP_NOTE_FALLBACK,
  DROP_NOTE_TEXT,
  STALLED_ID,
  type ChatAction,
  type ChatState,
  type DropReason,
  type PendingPhase,
  type PendingView,
  type Turn,
} from './chatTypes';
import { CANCELLED_TEXT, parseFailureCode, type FailureCode } from './failureCopy';

const TYPE_AGENT_REPLY = 'agent.reply';
const TYPE_TASK_CREATED = 'task.created';
const TYPE_TASK_FAILED = 'task.failed';
const TYPE_TASK_COMPLETED = 'task.completed';
const TYPE_TASK_CANCELLED = 'task.cancelled';
const TYPE_AGENT_MESSAGE = 'agent_message';
const TYPE_DROPPED = 'agent.message.dropped';
const TYPE_ROOM_WAKE_CAPPED = 'room.wake_capped';
const TYPE_ROOM_MENTION_IGNORED = 'room.mention_ignored';
const NOTE_PREFIX = 'dropped-note-';
const CANCELLED_PREFIX = 'cancelled-';
const SEND_ERROR_PREFIX = 'send-error-';
const TASK_ERROR_PREFIX = 'task-error-';

export * from './chatTypes';

function text(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function settle(state: ChatState): ChatState {
  const working = state.pending.length > 0 || state.awaiting > 0;
  return { ...state, working, phase: working ? state.phase : 'thinking' };
}

/** The "@handle is working…" status: clears on stall, though `working` stays true for Retry. */
export function showsWorking(state: ChatState): boolean {
  return state.working && state.phase !== 'stalled';
}

function lastUserTurnId(turns: Turn[]): string | undefined {
  return [...turns].reverse().find((turn) => turn.role === 'user')?.id;
}

/** Where and by whom a failure was reported, when the event says. */
interface FailureMeta {
  at?: string;
  agentId?: string;
}

function failureTurn(state: ChatState, taskId: string, code: FailureCode, meta: FailureMeta): Turn {
  const userTurnId = lastUserTurnId(state.turns);
  const turn: Turn = {
    id: `${TASK_ERROR_PREFIX}${taskId}`,
    role: 'failure',
    text: '',
    code,
    taskId,
    at: meta.at ?? new Date().toISOString(),
  };
  if (meta.agentId) turn.agentId = meta.agentId;
  if (userTurnId !== undefined) {
    turn.userTurnId = userTurnId;
    turn.retryCount = state.retries[userTurnId] ?? 0;
  }
  return turn;
}

function withTaskFailure(
  state: ChatState,
  taskId: string,
  code: FailureCode,
  meta: FailureMeta,
): Turn[] {
  const id = `${TASK_ERROR_PREFIX}${taskId}`;
  if (state.turns.some((turn) => turn.id === id)) return state.turns;
  return [...state.turns, failureTurn(state, taskId, code, meta)];
}

function stoppedNote(turns: Turn[]): Turn {
  const id = `${CANCELLED_PREFIX}${String(turns.length)}`;
  return { id, role: 'note', text: CANCELLED_TEXT, reason: CANCELLED_REASON };
}

function closeTask(
  state: ChatState,
  taskId: string,
  failure: FailureCode | null,
  meta: FailureMeta = {},
): ChatState {
  if (!taskId) return state;
  const known = state.pending.includes(taskId);
  const closed = { ...state.closed, [taskId]: failure ?? state.closed[taskId] ?? null };
  const pending = state.pending.filter((id) => id !== taskId);
  const turns =
    known && failure !== null ? withTaskFailure(state, taskId, failure, meta) : state.turns;
  return settle({ ...state, closed, pending, turns });
}

/** A task the server cancelled: it ends quietly with the same 'Stopped.' note. */
function closeCancelled(state: ChatState, taskId: string): ChatState {
  if (!taskId) return state;
  const known = state.pending.includes(taskId);
  const next = closeTask(state, taskId, null);
  return known ? { ...next, turns: [...next.turns, stoppedNote(next.turns)] } : next;
}

/** True when the event belongs to this thread's conversation (directly or through its tasks). */
function concerns(state: ChatState, event: ThreadItem, threadId: string): boolean {
  if (isAgentMessageItem(event)) return event.thread_id === threadId;
  const own = text(event.payload, 'threadId');
  if (own !== '') return own === threadId;
  const taskId = text(event.payload, 'taskId') || (event.task_id ?? '');
  return taskId !== '' && (state.pending.includes(taskId) || state.tasks.includes(taskId));
}

/** Any new event of the pending turn restarts its clock. */
function touch(state: ChatState, event: ThreadItem, threadId: string): ChatState {
  if (!state.working || state.seen.includes(event.id)) return state;
  if (!concerns(state, event, threadId)) return state;
  return { ...state, phase: 'thinking', activity: state.activity + 1 };
}

/** Forgets every pending task and send: late events of theirs no longer show as working. */
function abandon(state: ChatState): ChatState {
  const closed = { ...state.closed };
  state.pending.forEach((id) => {
    closed[id] = closed[id] ?? null;
  });
  const abandoned = state.abandoned + state.awaiting;
  return settle({
    ...state,
    pending: [],
    awaiting: 0,
    abandoned,
    closed,
    activity: state.activity + 1,
  });
}

function cancelTurn(state: ChatState): ChatState {
  if (!state.working) return state;
  const next = abandon(state);
  return { ...next, turns: [...next.turns, stoppedNote(next.turns)] };
}

/**
 * Text of the user message a failed or stalled turn belongs to.
 * @param state - current state.
 * @param id - id of the failure turn, or STALLED_ID.
 * @returns the text, or undefined when the turn is gone (already retried).
 */
export function retryText(state: ChatState, id: string): string | undefined {
  const failure = state.turns.find((turn) => turn.id === id && turn.role === 'failure');
  if (id !== STALLED_ID && !failure) return undefined;
  if (id === STALLED_ID && !(state.working && state.phase === 'stalled')) return undefined;
  const userId = failure?.userTurnId ?? lastUserTurnId(state.turns);
  return state.turns.find((turn) => turn.id === userId)?.text;
}

function retry(state: ChatState, id: string, quiet: boolean): ChatState {
  if (retryText(state, id) === undefined) return state;
  const failure = state.turns.find((turn) => turn.id === id);
  const base = failure ? state : abandon(state);
  const userId = failure?.userTurnId ?? lastUserTurnId(state.turns);
  const retries = userId
    ? { ...base.retries, [userId]: (base.retries[userId] ?? 0) + 1 }
    : base.retries;
  return settle({
    ...base,
    turns: base.turns.filter((turn) => turn.id !== id),
    retries,
    awaiting: quiet ? base.awaiting : base.awaiting + 1,
    phase: 'thinking',
    activity: base.activity + 1,
  });
}

function retryFailed(
  state: ChatState,
  action: Extract<ChatAction, { type: 'retryFailed' }>,
): ChatState {
  const { turn, message } = action;
  const base = failSend(state, message);
  if (!turn) return base;
  const userId = turn.userTurnId;
  const count = userId ? Math.max(0, (state.retries[userId] ?? 0) - 1) : 0;
  const retries = userId ? { ...state.retries, [userId]: count } : state.retries;
  const awaiting = action.quiet ? state.awaiting : Math.max(0, state.awaiting - 1);
  return settle({ ...state, retries, awaiting, turns: [...state.turns, turn] });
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
  if (state.abandoned > 0 && !state.tasks.includes(taskId)) {
    const closed = { ...state.closed, [taskId]: state.closed[taskId] ?? null };
    const tasks = [...state.tasks, taskId];
    return { ...state, abandoned: state.abandoned - 1, closed, tasks };
  }
  const early = state.closed[taskId];
  const pending = taskId in state.closed ? state.pending : [...state.pending, taskId];
  const turns =
    typeof early === 'string'
      ? withTaskFailure(state, taskId, early, { at: event.occurred_at })
      : state.turns;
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

function applyFailed(state: ChatState, event: ApiEvent, taskId: string): ChatState {
  const agentId = text(event.payload, 'agentId') || text(event.payload, 'ownerAgentId');
  const meta = { at: event.occurred_at, agentId };
  return closeTask(state, taskId, parseFailureCode(event.payload.code), meta);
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
      return otherThread(event, threadId) ? state : applyFailed(state, event, taskId);
    case TYPE_TASK_COMPLETED:
      return otherThread(event, threadId) ? state : closeTask(state, taskId, null);
    case TYPE_TASK_CANCELLED:
      return otherThread(event, threadId) ? state : closeCancelled(state, taskId);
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
  if (isAgentMessageItem(event))
    return applyAgentMessage(touch(state, event, threadId), event, threadId);
  if (event.type === TYPE_AGENT_MESSAGE) return state;
  if (event.type.startsWith('approval.')) return touch(state, event, threadId);
  if (state.seen.includes(event.id)) return state;
  const touched = touch(state, event, threadId);
  return applyEvent({ ...touched, seen: [...state.seen, event.id] }, event, threadId);
}

function failSend(state: ChatState, message: string): ChatState {
  const id = `${SEND_ERROR_PREFIX}${String(state.turns.length)}`;
  const turn: Turn = { id, role: 'error', text: `Error: ${message}` };
  const awaiting = Math.max(0, state.awaiting - 1);
  return settle({ ...state, awaiting, turns: [...state.turns, turn] });
}

function setPhase(state: ChatState, phase: PendingPhase): ChatState {
  return state.working && state.phase !== phase ? { ...state, phase } : state;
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
    case 'phase':
      return setPhase(state, action.phase);
    case 'touch':
      return state.working ? { ...state, phase: 'thinking', activity: state.activity + 1 } : state;
    case 'cancel':
      return cancelTurn(state);
    case 'retried':
      return retry(state, action.id, action.quiet === true);
    case 'retryFailed':
      return retryFailed(state, action);
    case 'event':
      return applyOnce(state, action.event, action.threadId);
  }
}

/**
 * The pending row's view of a conversation.
 * @param state - current state.
 * @param waiting - true while an approval of this thread is open.
 * @returns the view, or undefined when no turn is pending.
 */
export function pendingView(state: ChatState, waiting: boolean): PendingView | undefined {
  if (!state.working) return undefined;
  const userId = lastUserTurnId(state.turns);
  const retryCount = userId === undefined ? 0 : (state.retries[userId] ?? 0);
  return { phase: waiting ? 'waiting' : state.phase, retryCount };
}
