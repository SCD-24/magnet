import type { ApiEvent, ThreadItem } from '../api';
import { isAgentMessageItem } from '../threadItem';
import type { AgentMarkState } from './AgentMark';
import { toolLabel } from './toolProgress';

const TYPE_TASK_CREATED = 'task.created';
const TYPE_TASK_COMPLETED = 'task.completed';
const TYPE_TASK_FAILED = 'task.failed';
const TYPE_TASK_CANCELLED = 'task.cancelled';
const TYPE_TOOL_STARTED = 'tool.started';
const TYPE_TOOL_OUTCOME = 'tool.outcome';
const TYPE_APPROVAL_REQUESTED = 'approval.requested';
const TYPE_APPROVAL_DECIDED = 'approval.decided';
const TYPE_QUESTION_ASKED = 'question.asked';
const TYPE_QUESTION_ANSWERED = 'question.answered';
const TYPE_QUESTION_EXPIRED = 'question.expired';
const QUESTION_KEY = 'question:';
const MAX_ENDED = 100;
export const SETTLE_MS = 4000;

type TaskPhase = 'thinking' | 'working' | 'waiting';

export interface AgentActivityState {
  running: Record<string, { agentId: string; phase: TaskPhase }>;
  owners: Record<string, string>;
  ended: Record<string, 'done' | 'blocked'>;
  closed: string[];
}

export const initialAgentActivity: AgentActivityState = {
  running: {},
  owners: {},
  ended: {},
  closed: [],
};

export const ACTIVITY_RESET = 'reset' as const;
export const ACTIVITY_SETTLE = 'settle';
export interface ActivitySelect {
  selectedAgentId: string;
}
export type ActivityAction =
  ThreadItem | ActivitySelect | typeof ACTIVITY_RESET | typeof ACTIVITY_SETTLE;

type Payload = Record<string, unknown>;

function str(payload: Payload, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const rest = { ...record };
  delete rest[key];
  return rest;
}

function taskIdOf(event: { payload: Payload; task_id?: string | null }): string {
  return str(event.payload, 'taskId') || (event.task_id ?? '');
}

function agentOf(
  state: AgentActivityState,
  event: { payload: Payload; agent_id?: string | null },
  taskId: string,
): string {
  return (
    state.owners[taskId] ??
    (str(event.payload, 'ownerAgentId') || str(event.payload, 'agentId') || (event.agent_id ?? ''))
  );
}

function setPhase(
  state: AgentActivityState,
  key: string,
  agentId: string,
  phase: TaskPhase,
): AgentActivityState {
  if (!key || !agentId || state.closed.includes(key)) return state;
  const current = state.running[key];
  if (current?.agentId === agentId && current.phase === phase) return state;
  const owners = key.startsWith(QUESTION_KEY) ? state.owners : { ...state.owners, [key]: agentId };
  return {
    ...state,
    owners,
    running: { ...state.running, [key]: { agentId, phase } },
    ended: without(state.ended, agentId),
  };
}

function end(
  state: AgentActivityState,
  taskId: string,
  outcome: 'done' | 'blocked' | undefined,
): AgentActivityState {
  if (!taskId) return state;
  const agentId = state.running[taskId]?.agentId ?? state.owners[taskId];
  const closed = [...state.closed.filter((id) => id !== taskId), taskId].slice(-MAX_ENDED);
  const running = without(state.running, taskId);
  const stillRunning = Object.values(running).some((entry) => entry.agentId === agentId);
  const ended =
    agentId && outcome && !stillRunning ? { ...state.ended, [agentId]: outcome } : state.ended;
  return { ...state, running, closed, ended };
}

function onTool(state: AgentActivityState, event: ApiEvent) {
  const taskId = taskIdOf(event);
  const known = state.running[taskId];
  if (!known && !state.owners[taskId] && !agentOf(state, event, taskId)) return state;
  const phase = event.type === TYPE_TOOL_STARTED ? 'working' : 'thinking';
  return setPhase(state, taskId, agentOf(state, event, taskId), phase);
}

function onApproval(state: AgentActivityState, event: ApiEvent) {
  const taskId = taskIdOf(event);
  const agentId = agentOf(state, event, taskId);
  const phase = event.type === TYPE_APPROVAL_REQUESTED ? 'waiting' : 'working';
  if (phase === 'working' && state.running[taskId]?.phase !== 'waiting') return state;
  return setPhase(state, taskId, agentId, phase);
}

function onQuestion(state: AgentActivityState, event: ApiEvent) {
  const questionId = str(event.payload, 'id');
  const taskId = str(event.payload, 'taskId');
  const agentId = str(event.payload, 'agentId') || (event.agent_id ?? '');
  if (event.type === TYPE_QUESTION_ASKED) {
    return setPhase(state, taskId || `${QUESTION_KEY}${questionId}`, agentId, 'waiting');
  }
  const open = state.running[`${QUESTION_KEY}${questionId}`];
  if (open) return { ...state, running: without(state.running, `${QUESTION_KEY}${questionId}`) };
  if (taskId && state.running[taskId]?.phase === 'waiting') {
    return setPhase(state, taskId, state.running[taskId].agentId, 'thinking');
  }
  return state;
}

function onlyBlocked(ended: AgentActivityState['ended']): AgentActivityState['ended'] {
  return Object.fromEntries(Object.entries(ended).filter(([, outcome]) => outcome === 'blocked'));
}

function settle(state: AgentActivityState): AgentActivityState {
  return Object.values(state.ended).includes('done')
    ? { ...state, ended: onlyBlocked(state.ended) }
    : state;
}

function dismissBlocked(state: AgentActivityState, agentId: string): AgentActivityState {
  if (state.ended[agentId] !== 'blocked') return state;
  return { ...state, ended: without(state.ended, agentId) };
}

const OUTCOMES = new Map<string, 'done' | 'blocked' | undefined>([
  [TYPE_TASK_COMPLETED, 'done'],
  [TYPE_TASK_FAILED, 'blocked'],
  [TYPE_TASK_CANCELLED, undefined],
]);

function onEnd(state: AgentActivityState, event: ApiEvent): AgentActivityState {
  return OUTCOMES.has(event.type) ? end(state, taskIdOf(event), OUTCOMES.get(event.type)) : state;
}

function onEvent(state: AgentActivityState, event: ApiEvent) {
  switch (event.type) {
    case TYPE_TASK_CREATED: {
      const taskId = taskIdOf(event);
      return setPhase(state, taskId, agentOf(state, event, taskId), 'thinking');
    }
    case TYPE_TOOL_STARTED:
    case TYPE_TOOL_OUTCOME:
      return onTool(state, event);
    case TYPE_APPROVAL_REQUESTED:
    case TYPE_APPROVAL_DECIDED:
      return onApproval(state, event);
    case TYPE_QUESTION_ASKED:
    case TYPE_QUESTION_ANSWERED:
    case TYPE_QUESTION_EXPIRED:
      return onQuestion(state, event);
    default:
      return onEnd(state, event);
  }
}

export function agentActivityReducer(
  state: AgentActivityState,
  action: ActivityAction,
): AgentActivityState {
  if (action === ACTIVITY_RESET) {
    const blocked = onlyBlocked(state.ended);
    return Object.keys(blocked).length === 0
      ? initialAgentActivity
      : { ...initialAgentActivity, ended: blocked };
  }
  if (action === ACTIVITY_SETTLE) return settle(state);
  if ('selectedAgentId' in action) return dismissBlocked(state, action.selectedAgentId);
  if (isAgentMessageItem(action) || action.type === 'agent_message') return state;
  return onEvent(state, action);
}

const PRIORITY: readonly TaskPhase[] = ['thinking', 'working', 'waiting'];

export function activityStates(state: AgentActivityState): Record<string, AgentMarkState> {
  const states: Record<string, AgentMarkState> = { ...state.ended };
  const entries = Object.values(state.running);
  for (const phase of PRIORITY) {
    for (const entry of entries) if (entry.phase === phase) states[entry.agentId] = phase;
  }
  return states;
}

export interface TaskTrace {
  step?: string;
  lastAt?: string;
}

export type TaskTraces = Readonly<Record<string, TaskTrace>>;

function traceOf(previous: TaskTrace | undefined, event: ApiEvent): TaskTrace {
  const lastAt = event.occurred_at ?? previous?.lastAt;
  const at = lastAt === undefined ? {} : { lastAt };
  if (event.type === TYPE_TOOL_STARTED) {
    return { step: toolLabel(str(event.payload, 'toolRef'), str(event.payload, 'action')), ...at };
  }
  if (event.type === TYPE_TOOL_OUTCOME) return at;
  return { ...previous, ...at };
}

export function taskTraceReducer(state: TaskTraces, action: ActivityAction): TaskTraces {
  if (action === ACTIVITY_RESET) return {};
  if (action === ACTIVITY_SETTLE || 'selectedAgentId' in action) return state;
  if (isAgentMessageItem(action) || action.type === 'agent_message') return state;
  const taskId = taskIdOf(action);
  if (!taskId) return state;
  if (OUTCOMES.has(action.type)) return without(state, taskId);
  return { ...state, [taskId]: traceOf(state[taskId], action) };
}
