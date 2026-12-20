import type { ApiEvent, ThreadItem } from '../api';
import { chatReducer } from './chatState';
import type { ChatAction, ChatState } from './chatTypes';

export interface SubAgentsAction {
  type: 'subAgents';
  taskId: string;
}

export type ChatSignalAction = ChatAction | SubAgentsAction;

function bump(state: ChatState, taskId: string): ChatState {
  const signals = state.subAgents ?? {};
  return { ...state, subAgents: { ...signals, [taskId]: (signals[taskId] ?? 0) + 1 } };
}

function flagged(state: ChatState, taskId: string): boolean {
  return state.subAgents?.[taskId] !== undefined;
}

function readEvent(event: ThreadItem): { taskId: string; count: number } {
  const { payload, task_id: column, sub_agents: count } = event as Partial<ApiEvent>;
  const named = payload?.['taskId'];
  const taskId = (typeof named === 'string' ? named : '') || (column ?? '');
  return { taskId, count: typeof count === 'number' ? count : 0 };
}

function onEvent(next: ChatState, before: ChatState, event: ThreadItem): ChatState {
  const { taskId, count } = readEvent(event);
  if (taskId === '' || !next.tasks.includes(taskId)) return next;
  if (!flagged(next, taskId)) return count > 0 ? bump(next, taskId) : next;
  if (before.seen.includes(event.id)) return next;
  return before.pending.includes(taskId) ? bump(next, taskId) : next;
}

export function chatWithSubAgents(state: ChatState, action: ChatSignalAction): ChatState {
  if (action.type === 'subAgents') {
    return state.tasks.includes(action.taskId) ? bump(state, action.taskId) : state;
  }
  const next = chatReducer(state, action);
  return action.type === 'event' ? onEvent(next, state, action.event) : next;
}
