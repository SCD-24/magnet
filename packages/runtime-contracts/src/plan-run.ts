import type { SpawnCall } from './sub-agent-activities.js';

export const PLAN_RUN_ACTIVITY = 'runPlanRun';

export interface RunPlanRunInput {
  userId: string;
  taskId: string;
  parentAgentId: string;
  runId: string;
}

export interface RunPlanRunResult {
  content: string;
  taint: string[];
  isError?: boolean;
}

export const PLAN_RUN_START_TO_CLOSE_MINUTES = 150;
export const PLAN_RUN_HEARTBEAT_SECONDS = 90;
export const PLAN_RUN_ATTEMPTS = 3;
export const PLAN_RUN_TICK_SECONDS = 25;
export const PLAN_RUN_MAX_MINUTES_LIMIT = PLAN_RUN_START_TO_CLOSE_MINUTES;
export const PLAN_RESOLVE_MAX_MINUTES = 15;

export const PLAN_RUN_FAILED_TEXT =
  'the run could not be completed; nothing was recorded as passed. Ask again, and tell the user if it fails twice';
export const PLAN_RUN_UNTRUSTED_TAINT = 'web';

export const PLAN_RUN_FAIL_ACTIVITY = 'failPlanRun';

export interface FailPlanRunInput {
  userId: string;
  runId: string;
  error: string;
}

export const PLAN_RUN_FAIL_START_TO_CLOSE_SECONDS = 30;
export const PLAN_RUN_FAIL_ATTEMPTS = 3;

export function isPlanRunCall(call: SpawnCall): boolean {
  return call.planRun !== undefined && call.review === undefined;
}
