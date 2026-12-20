import type { PlanNeeds } from '@magnet/api-contract/plan-view';
import type { ThreadItem } from '../api';

const TOOL_OUTCOME = 'tool.outcome';
const PLAN_TOOL_PREFIX = 'plan@';
const FINISH_EVENTS = new Set(['task.completed', 'task.failed']);
const TASK_FAILED = 'task.failed';
export const MAX_PLAN_TASKS = 100;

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

export function needsText(needs: PlanNeeds): string {
  return NEEDS_TEXT[needs];
}

export function needsCount(plans: ReadonlyArray<{ needs: PlanNeeds | null }>): number {
  return plans.filter((plan) => plan.needs !== null).length;
}

function track(tasks: Set<string>, taskId: string): void {
  tasks.delete(taskId);
  tasks.add(taskId);
  if (tasks.size <= MAX_PLAN_TASKS) return;
  const oldest = tasks.values().next().value;
  if (oldest !== undefined) tasks.delete(oldest);
}

function finishesOwnTask(event: StreamEvent, agentId: string, tasks: Set<string>): boolean {
  if (typeof event.type !== 'string' || !FINISH_EVENTS.has(event.type)) return false;
  const known = typeof event.task_id === 'string' && tasks.delete(event.task_id);
  return known || (event.type === TASK_FAILED && event.payload?.agentId === agentId);
}

function isPlanOutcome(event: StreamEvent): boolean {
  const toolRef = event.payload?.toolRef;
  return (
    event.type === TOOL_OUTCOME &&
    typeof toolRef === 'string' &&
    toolRef.startsWith(PLAN_TOOL_PREFIX)
  );
}

export function isPlanEvent(item: ThreadItem, agentId: string, tasks: Set<string>): boolean {
  const event = item as StreamEvent;
  const own = event.agent_id === agentId || event.payload?.agentId === agentId;
  if (!own || FINISH_EVENTS.has(String(event.type))) return finishesOwnTask(event, agentId, tasks);
  if (typeof event.task_id === 'string') track(tasks, event.task_id);
  return isPlanOutcome(event);
}
