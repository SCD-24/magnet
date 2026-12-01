import type { SpawnCall } from './sub-agent-activities.js';

/** Name of the activity agent-runtime runs for a plan-run spawn call. */
export const PLAN_RUN_ACTIVITY = 'runPlanRun';

/** Input of the runPlanRun activity. */
export interface RunPlanRunInput {
  userId: string;
  taskId: string;
  parentAgentId: string;
  runId: string;
}

/** Result of the runPlanRun activity: the tool result handed back to the lead. */
export interface RunPlanRunResult {
  content: string;
  taint: string[];
  isError?: boolean;
}

/** Start-to-close limit of the runPlanRun activity, in minutes. */
export const PLAN_RUN_START_TO_CLOSE_MINUTES = 150;
/** Heartbeat timeout of the runPlanRun activity, in seconds. */
export const PLAN_RUN_HEARTBEAT_SECONDS = 90;
/** Max attempts of the runPlanRun activity. */
export const PLAN_RUN_ATTEMPTS = 3;
/** Length of the timer the activity heartbeats on for its whole life, in seconds. */
export const PLAN_RUN_TICK_SECONDS = 25;
/** Largest configured run budget in minutes; never larger than the activity's own limit. */
export const PLAN_RUN_MAX_MINUTES_LIMIT = PLAN_RUN_START_TO_CLOSE_MINUTES;
/** Largest time, in minutes, a plan-resolve step may take. */
export const PLAN_RESOLVE_MAX_MINUTES = 15;

/** Tool result text when a run failed for good. */
export const PLAN_RUN_FAILED_TEXT =
  'the run could not be completed; nothing was recorded as passed. Ask again, and tell the user if it fails twice';
/** Taint label on every plan-run result: its content comes from the repository. */
export const PLAN_RUN_UNTRUSTED_TAINT = 'web';

/** Name of the short activity the workflow runs so a run row never stays live. */
export const PLAN_RUN_FAIL_ACTIVITY = 'failPlanRun';

/** Input of the failPlanRun activity. */
export interface FailPlanRunInput {
  userId: string;
  runId: string;
  error: string;
}

/** Start-to-close limit of the failPlanRun activity, in seconds. */
export const PLAN_RUN_FAIL_START_TO_CLOSE_SECONDS = 30;
/** Max attempts of the failPlanRun activity. */
export const PLAN_RUN_FAIL_ATTEMPTS = 3;

/** True when the call is a plan-run call: `planRun` is set and `review` is not. */
export function isPlanRunCall(call: SpawnCall): boolean {
  return call.planRun !== undefined && call.review === undefined;
}
