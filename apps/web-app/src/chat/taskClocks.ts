import type { AliveStatus } from '@magnet/runtime-contracts';
import type { ThreadItem } from '../api';
import { isAgentMessageItem } from '../threadItem';
import type { ChatAction, ChatState, PendingPhase } from './chatTypes';

type Clocks = Pick<ChatState, 'taskPhase' | 'taskActivity' | 'taskTimes' | 'taskStatus'>;

export function taskStalled(state: ChatState, taskId: string): boolean {
  return state.taskPhase[taskId] === 'stalled';
}

export interface AgentPending {
  taskId: string;
  agentId: string;
  phase: PendingPhase;
}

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

export function openClock(state: ChatState, taskId: string, at?: string): Clocks {
  const times = at ? { startedAt: at, lastAt: at } : {};
  return {
    taskPhase: { ...state.taskPhase, [taskId]: 'thinking' },
    taskActivity: { ...state.taskActivity, [taskId]: 0 },
    taskTimes: { ...state.taskTimes, [taskId]: times },
  };
}

export function forgetClock(state: ChatState, taskId: string): Clocks {
  return {
    taskPhase: omit(state.taskPhase, taskId),
    taskActivity: omit(state.taskActivity, taskId),
    taskTimes: omit(state.taskTimes ?? {}, taskId),
    taskStatus: omit(state.taskStatus ?? {}, taskId),
  };
}

function withStatus(
  state: ChatState,
  taskId: string,
  status?: AliveStatus,
): Pick<ChatState, 'taskStatus'> {
  if (!status && !state.taskStatus?.[taskId]) return {};
  const rest = omit(state.taskStatus ?? {}, taskId);
  return { taskStatus: status ? { ...rest, [taskId]: status } : rest };
}

export function pendingStatus(state: ChatState): AliveStatus | undefined {
  const id = state.pending.find((taskId) => state.taskStatus?.[taskId]);
  return id === undefined ? undefined : state.taskStatus?.[id];
}

function restartTask(
  state: ChatState,
  taskId: string,
  phase: PendingPhase = 'thinking',
  status?: AliveStatus,
): ChatState {
  if (taskId === '' || !state.pending.includes(taskId)) return state;
  const taskPhase = { ...state.taskPhase, [taskId]: phase };
  const taskActivity = { ...state.taskActivity, [taskId]: (state.taskActivity[taskId] ?? 0) + 1 };
  return { ...state, taskPhase, taskActivity, ...withStatus(state, taskId, status) };
}

export function touchTask(state: ChatState, event: ThreadItem): ChatState {
  if (isAgentMessageItem(event)) return state;
  const raw = event.payload['taskId'];
  const taskId = (typeof raw === 'string' ? raw : '') || (event.task_id ?? '');
  const next = restartTask(state, taskId);
  if (next === state || !event.occurred_at) return next;
  const times = { ...next.taskTimes?.[taskId], lastAt: event.occurred_at };
  return { ...next, taskTimes: { ...next.taskTimes, [taskId]: times } };
}

export function alive(
  state: ChatState,
  taskId?: string,
  queued = false,
  status?: AliveStatus,
): ChatState {
  const phase = queued ? 'queued' : 'thinking';
  const next = taskId === undefined ? state : restartTask(state, taskId, phase, status);
  if (taskId !== undefined && next === state) return state;
  if (!state.working) return next;
  return { ...next, phase, activity: state.activity + 1 };
}

export function setTaskPhase(state: ChatState, taskId: string, phase: PendingPhase): ChatState {
  if (!state.pending.includes(taskId) || state.taskPhase[taskId] === phase) return state;
  return { ...state, taskPhase: { ...state.taskPhase, [taskId]: phase } };
}

export function aliveFor(state: ChatState, action: ChatAction): ChatState {
  if (action.type !== 'alive') return alive(state);
  return alive(state, action.taskId, action.queued === true, action.status);
}
