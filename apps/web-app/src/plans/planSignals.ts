import type { PlanNeeds } from '@magnet/api-contract/plan-view';
import type { ThreadItem } from '../api';

/** The stream event of one finished tool call. */
const TOOL_OUTCOME = 'tool.outcome';
/** Tool refs of the plan tool start with it. */
const PLAN_TOOL_PREFIX = 'plan@';
/** Stream event types that end a task; a failed task counts as finished. */
const FINISH_EVENTS = new Set(['task.completed', 'task.failed']);
/** The failure event, the one finish event that names its agent in the payload. */
const TASK_FAILED = 'task.failed';
/** Most task ids remembered at once; beyond it the oldest is forgotten. */
export const MAX_PLAN_TASKS = 100;

/** The fields of a stream event read here. */
type StreamEvent = {
  type?: unknown;
  agent_id?: string | null;
  task_id?: string | null;
  payload?: Record<string, unknown>;
};

const NEEDS_TEXT: Record<PlanNeeds, string> = {
  answer: 'waits for your answer',
  approval: 'waits for your approval',
  checks: 'Checks to approve',
  acknowledgement: 'has a finding for you to acknowledge',
  gate_ack: 'Gate to acknowledge',
  pr_blocked: 'Pull request waiting for you',
  standards: 'Standards to decide',
};

/**
 * What a plan waits on from the user, as words that follow the plan's name.
 * @param needs - what the plan waits for.
 * @returns the text.
 */
export function needsText(needs: PlanNeeds): string {
  return NEEDS_TEXT[needs];
}

/**
 * How many plans wait on the user.
 * @param plans - the listed plans.
 * @returns the count of plans whose `needs` is set.
 */
export function needsCount(plans: ReadonlyArray<{ needs: PlanNeeds | null }>): number {
  return plans.filter((plan) => plan.needs !== null).length;
}

/** Remembers a task id, forgetting the oldest one beyond MAX_PLAN_TASKS. */
function track(tasks: Set<string>, taskId: string): void {
  tasks.delete(taskId);
  tasks.add(taskId);
  if (tasks.size <= MAX_PLAN_TASKS) return;
  const oldest = tasks.values().next().value;
  if (oldest !== undefined) tasks.delete(oldest);
}

/** Whether a finish event ends a task of this agent; a remembered task id is forgotten. */
function finishesOwnTask(event: StreamEvent, agentId: string, tasks: Set<string>): boolean {
  if (typeof event.type !== 'string' || !FINISH_EVENTS.has(event.type)) return false;
  const known = typeof event.task_id === 'string' && tasks.delete(event.task_id);
  return known || (event.type === TASK_FAILED && event.payload?.agentId === agentId);
}

/** Whether the event is a tool outcome of a plan tool call. */
function isPlanOutcome(event: StreamEvent): boolean {
  const toolRef = event.payload?.toolRef;
  return (
    event.type === TOOL_OUTCOME &&
    typeof toolRef === 'string' &&
    toolRef.startsWith(PLAN_TOOL_PREFIX)
  );
}

/**
 * Whether a stream item may have changed this agent's plans: a tool outcome of a plan tool call
 * of the agent, or the end of one of its tasks. An event of the agent only remembers its task id,
 * since task.completed carries no agent id.
 * @param item - the stream item.
 * @param agentId - the agent whose plans are shown.
 * @param tasks - task ids of the agent seen so far; updated in place.
 * @returns true when the plans should be read again.
 */
export function isPlanEvent(item: ThreadItem, agentId: string, tasks: Set<string>): boolean {
  const event = item as StreamEvent;
  const own = event.agent_id === agentId || event.payload?.agentId === agentId;
  if (!own || FINISH_EVENTS.has(String(event.type))) return finishesOwnTask(event, agentId, tasks);
  if (typeof event.task_id === 'string') track(tasks, event.task_id);
  return isPlanOutcome(event);
}
