import type { ThreadItem } from '../api';
import { isAgentMessageItem } from '../threadItem';
import type { ChatAction, ChatState, PendingPhase } from './chatTypes';

/** The clocks of a conversation's pending tasks: a room runs one per woken agent. */
type Clocks = Pick<ChatState, 'taskPhase' | 'taskActivity' | 'taskTimes'>;

/** True once this pending task's own clock ran out. */
export function taskStalled(state: ChatState, taskId: string): boolean {
  return state.taskPhase[taskId] === 'stalled';
}

/** One woken agent's placeholder in a room: its task, and how far that task has got. */
export interface AgentPending {
  taskId: string;
  agentId: string;
  phase: PendingPhase;
}

/**
 * The placeholder of every pending task that has an owner, in the order the tasks were created
 * (a stable order, whichever agent answers first).
 * @param state - current state.
 * @returns one entry per owned pending task.
 */
export function agentPendings(state: ChatState): AgentPending[] {
  return state.pending.flatMap((taskId) => {
    const agentId = state.owners[taskId];
    if (!agentId) return [];
    return [{ taskId, agentId, phase: state.taskPhase[taskId] ?? 'thinking' }];
  });
}

function omit<T>(record: Record<string, T>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([id]) => id !== key));
}

/** Starts a task's clock at 'thinking'; `at` is the ISO time of its task.created. */
export function openClock(state: ChatState, taskId: string, at?: string): Clocks {
  const times = at ? { startedAt: at, lastAt: at } : {};
  return {
    taskPhase: { ...state.taskPhase, [taskId]: 'thinking' },
    taskActivity: { ...state.taskActivity, [taskId]: 0 },
    taskTimes: { ...state.taskTimes, [taskId]: times },
  };
}

/** Stops a finished task's clock. */
export function forgetClock(state: ChatState, taskId: string): Clocks {
  return {
    taskPhase: omit(state.taskPhase, taskId),
    taskActivity: omit(state.taskActivity, taskId),
    taskTimes: omit(state.taskTimes ?? {}, taskId),
  };
}

function restartTask(
  state: ChatState,
  taskId: string,
  phase: PendingPhase = 'thinking',
): ChatState {
  if (taskId === '' || !state.pending.includes(taskId)) return state;
  const taskPhase = { ...state.taskPhase, [taskId]: phase };
  const taskActivity = { ...state.taskActivity, [taskId]: (state.taskActivity[taskId] ?? 0) + 1 };
  return { ...state, taskPhase, taskActivity };
}

/** An event of a pending task restarts that task's clock only, never a sibling's. */
export function touchTask(state: ChatState, event: ThreadItem): ChatState {
  if (isAgentMessageItem(event)) return state;
  const raw = event.payload['taskId'];
  const taskId = (typeof raw === 'string' ? raw : '') || (event.task_id ?? '');
  const next = restartTask(state, taskId);
  if (next === state || !event.occurred_at) return next;
  const times = { ...next.taskTimes?.[taskId], lastAt: event.occurred_at };
  return { ...next, taskTimes: { ...next.taskTimes, [taskId]: times } };
}

/**
 * An alive frame of a pending task restarts that task's clock (reviving a stalled one) and, when
 * a turn is working, the single 1:1 clock. A `queued` frame (the task waits behind an earlier
 * one) moves the task to the 'queued' phase; the next plain frame or event moves it on. A task that is not pending changes nothing. Without a
 * task id it restarts only the single clock.
 */
export function alive(state: ChatState, taskId?: string, queued = false): ChatState {
  const phase = queued ? 'queued' : 'thinking';
  const next = taskId === undefined ? state : restartTask(state, taskId, phase);
  if (taskId !== undefined && next === state) return state;
  if (!state.working) return next;
  return { ...next, phase, activity: state.activity + 1 };
}

/** A task's timer fired: it moves on to this phase (a task that already finished is ignored). */
export function setTaskPhase(state: ChatState, taskId: string, phase: PendingPhase): ChatState {
  if (!state.pending.includes(taskId) || state.taskPhase[taskId] === phase) return state;
  return { ...state, taskPhase: { ...state.taskPhase, [taskId]: phase } };
}

/** A touch (no task) or alive action, applied: the queued flag only rides on an alive frame. */
export function aliveFor(state: ChatState, action: ChatAction): ChatState {
  if (action.type !== 'alive') return alive(state);
  return alive(state, action.taskId, action.queued === true);
}
