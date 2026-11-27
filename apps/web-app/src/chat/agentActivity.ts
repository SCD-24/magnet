import type { ApiEvent, ThreadItem } from '../api';
import { isAgentMessageItem } from '../threadItem';
import type { AgentMarkState } from './AgentMark';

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
/** Prefix of the key of a question that names no task. */
const QUESTION_KEY = 'question:';
/** Finished tasks remembered so a task.created that arrives after its own end adds nothing. */
const MAX_ENDED = 100;
/** How long `done` stays on a rail row before it goes still. `blocked` stays until the agent's next activity or the user opens its chat. */
export const SETTLE_MS = 4000;

/** What one running task is doing. */
type TaskPhase = 'thinking' | 'working' | 'waiting';

/** Per-agent tracking of what each agent is doing, built from the stream. */
export interface AgentActivityState {
  /** Running tasks and open questions by key, with the owner agent and phase of each. */
  running: Record<string, { agentId: string; phase: TaskPhase }>;
  /** Owner agent of each task seen, by task id, for events that do not name the agent. */
  owners: Record<string, string>;
  /** Agents whose latest task ended: `done` until `settle`, `blocked` until their next task or an ack. */
  ended: Record<string, 'done' | 'blocked'>;
  /** Recently ended task ids. */
  closed: string[];
}

/** Tracker with every agent idle. */
export const initialAgentActivity: AgentActivityState = {
  running: {},
  owners: {},
  ended: {},
  closed: [],
};

/** Action that forgets everything, because stream events may have been missed. */
export const ACTIVITY_RESET = 'reset' as const;
/** Action that drops `done`, so those rows go still. `blocked` stays. */
export const ACTIVITY_SETTLE = 'settle';
/** Action that drops one agent's `blocked`, because the user opened its chat. */
export interface ActivityAck {
  ack: string;
}
export type ActivityAction =
  ThreadItem | ActivityAck | typeof ACTIVITY_RESET | typeof ACTIVITY_SETTLE;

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

/** The agent an event is about: the task's known owner, else what the event itself names. */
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
  // A tool starting is work; its outcome hands the turn back to the model.
  const phase = event.type === TYPE_TOOL_STARTED ? 'working' : 'thinking';
  return setPhase(state, taskId, agentOf(state, event, taskId), phase);
}

function onApproval(state: AgentActivityState, event: ApiEvent) {
  const taskId = taskIdOf(event);
  const agentId = agentOf(state, event, taskId);
  const phase = event.type === TYPE_APPROVAL_REQUESTED ? 'waiting' : 'working';
  // A decision only moves a task that is waiting; a denial's outcome follows as tool.outcome.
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

/** Keeps only the `blocked` entries. */
function onlyBlocked(ended: AgentActivityState['ended']): AgentActivityState['ended'] {
  return Object.fromEntries(Object.entries(ended).filter(([, outcome]) => outcome === 'blocked'));
}

function settle(state: AgentActivityState): AgentActivityState {
  const hasDone = Object.values(state.ended).includes('done');
  return hasDone ? { ...state, ended: onlyBlocked(state.ended) } : state;
}

function acknowledge(state: AgentActivityState, agentId: string): AgentActivityState {
  return state.ended[agentId] === 'blocked'
    ? { ...state, ended: without(state.ended, agentId) }
    : state;
}

/** Whether a settle would change anything, so the hook only arms a timer for `done`. */
export function hasDone(state: AgentActivityState): boolean {
  return Object.values(state.ended).includes('done');
}

const OUTCOMES = new Map<string, 'done' | 'blocked' | undefined>([
  [TYPE_TASK_COMPLETED, 'done'],
  [TYPE_TASK_FAILED, 'blocked'],
  [TYPE_TASK_CANCELLED, undefined],
]);

/** A task ending: done, blocked or (cancelled) quietly. Any other type changes nothing. */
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

/**
 * Folds one stream item into the per-agent activity tracker. A task starts as `thinking`, is
 * `working` while a tool runs, `waiting` while an approval or question is open, and ends as
 * `done` (task.completed, fades after SETTLE_MS) or `blocked` (task.failed, stays until the
 * agent's next activity or an ack); a cancel ends it quietly. Agent messages
 * change nothing. A task seen only through a later event (the page opened mid-task) is tracked
 * from that event on.
 * @param state - current tracker state.
 * @param action - a stream item, ACTIVITY_RESET, ACTIVITY_SETTLE or an ack of one agent.
 * @returns the next state (the same object when nothing changed).
 */
export function agentActivityReducer(
  state: AgentActivityState,
  action: ActivityAction,
): AgentActivityState {
  // A reset forgets what was running, but a failure the user has not seen yet stays.
  if (action === ACTIVITY_RESET) {
    const blocked = onlyBlocked(state.ended);
    return Object.keys(blocked).length === 0
      ? initialAgentActivity
      : { ...initialAgentActivity, ended: blocked };
  }
  if (action === ACTIVITY_SETTLE) return settle(state);
  if (typeof action === 'object' && 'ack' in action) return acknowledge(state, action.ack);
  if (isAgentMessageItem(action) || action.type === 'agent_message') return state;
  return onEvent(state, action);
}

const PRIORITY: readonly TaskPhase[] = ['thinking', 'working', 'waiting'];

/**
 * The mark state of every agent that is doing something, by agent id; idle agents are absent.
 * Waiting beats working beats thinking when an agent runs several tasks; an agent that just
 * finished shows `done` until the tracker settles, or `blocked` until acknowledged or its next task.
 * @param state - tracker state.
 * @returns state per agent id.
 */
export function activityStates(state: AgentActivityState): Record<string, AgentMarkState> {
  const states: Record<string, AgentMarkState> = { ...state.ended };
  const entries = Object.values(state.running);
  // Lowest priority first, so a higher one overwrites it.
  for (const phase of PRIORITY) {
    for (const entry of entries) if (entry.phase === phase) states[entry.agentId] = phase;
  }
  return states;
}
