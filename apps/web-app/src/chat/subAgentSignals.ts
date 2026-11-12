import type { ApiEvent, ThreadItem } from '../api';
import { chatReducer } from './chatState';
import type { ChatAction, ChatState } from './chatTypes';

/** The stream repeated a sub-agent's liveness for this task: it has sub-agents, and they run. */
export interface SubAgentsAction {
  type: 'subAgents';
  taskId: string;
}

/** What the conversation reducer accepts: the chat's actions plus the sub-agents notice. */
export type ChatSignalAction = ChatAction | SubAgentsAction;

/** Marks the task as having sub-agents, or says again that they may have changed. */
function bump(state: ChatState, taskId: string): ChatState {
  const signals = state.subAgents ?? {};
  return { ...state, subAgents: { ...signals, [taskId]: (signals[taskId] ?? 0) + 1 } };
}

function flagged(state: ChatState, taskId: string): boolean {
  return state.subAgents?.[taskId] !== undefined;
}

/** The task a plain event is about and the sub-agent count the server put on it. */
function readEvent(event: ThreadItem): { taskId: string; count: number } {
  const { payload, task_id: column, sub_agents: count } = event as Partial<ApiEvent>;
  const named = payload?.['taskId'];
  const taskId = (typeof named === 'string' ? named : '') || (column ?? '');
  return { taskId, count: typeof count === 'number' ? count : 0 };
}

/**
 * An event of one of this thread's tasks. One that carries a sub-agent count marks its task, also
 * when the event was seen before: a stream that reconnects reads `task.created` again, by then
 * with the count. For a marked task that was still working, any new event may follow a change (a
 * sub-agent ended, the task ended), so the list is asked to reload. History of a finished task
 * marks it once.
 */
function onEvent(next: ChatState, before: ChatState, event: ThreadItem): ChatState {
  const { taskId, count } = readEvent(event);
  if (taskId === '' || !next.tasks.includes(taskId)) return next;
  if (!flagged(next, taskId)) return count > 0 ? bump(next, taskId) : next;
  if (before.seen.includes(event.id)) return next;
  return before.pending.includes(taskId) ? bump(next, taskId) : next;
}

/**
 * The conversation reducer with the per-task sub-agents signal: `subAgents[taskId]` exists once
 * the task is known to have sub-agents and changes whenever their list may have changed. The
 * chat lists sub-agents only for tasks in it, so a thread whose tasks never spawned asks nothing.
 * The signal comes from data the chat receives anyway (thread events, the sub-agents notice on
 * alive frames). The task's own alive frames say nothing about its sub-agents and change nothing.
 * @param state - current state.
 * @param action - a chat action or the sub-agents notice.
 * @returns the next state.
 */
export function chatWithSubAgents(state: ChatState, action: ChatSignalAction): ChatState {
  if (action.type === 'subAgents') {
    return state.tasks.includes(action.taskId) ? bump(state, action.taskId) : state;
  }
  const next = chatReducer(state, action);
  return action.type === 'event' ? onEvent(next, state, action.event) : next;
}
