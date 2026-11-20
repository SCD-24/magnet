import { CancellationScope, isCancellation, proxyActivities } from '@temporalio/workflow';
import {
  AGENT_RUNTIME_QUEUE,
  PLAN_RUN_ACTIVITY,
  PLAN_RUN_ATTEMPTS,
  PLAN_RUN_FAIL_ACTIVITY,
  PLAN_RUN_FAIL_ATTEMPTS,
  PLAN_RUN_FAIL_START_TO_CLOSE_SECONDS,
  PLAN_RUN_FAILED_TEXT,
  PLAN_RUN_HEARTBEAT_SECONDS,
  PLAN_RUN_START_TO_CLOSE_MINUTES,
  isPlanRunCall,
} from '@magnet/runtime-contracts';
import type {
  FailPlanRunInput,
  RunPlanRunInput,
  RunPlanRunResult,
  SpawnCall,
  TaskWorkflowInput,
  ToolResultModelBlock,
} from '@magnet/runtime-contracts';

type RunActivity = Record<
  typeof PLAN_RUN_ACTIVITY,
  (input: RunPlanRunInput) => Promise<RunPlanRunResult>
>;
type FailActivity = Record<
  typeof PLAN_RUN_FAIL_ACTIVITY,
  (input: FailPlanRunInput) => Promise<void>
>;

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;

// A check run takes far longer than the 30 s of the other agent-runtime activities; the activity
// heartbeats, so a lost worker is still noticed within the heartbeat timeout.
const runActs = proxyActivities<RunActivity>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: PLAN_RUN_START_TO_CLOSE_MINUTES * SECONDS_PER_MINUTE * MS_PER_SECOND,
  heartbeatTimeout: PLAN_RUN_HEARTBEAT_SECONDS * MS_PER_SECOND,
  retry: { maximumAttempts: PLAN_RUN_ATTEMPTS },
});

// Ends a run row the run activity left live, so a run never stays requested or running.
const failActs = proxyActivities<FailActivity>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: PLAN_RUN_FAIL_START_TO_CLOSE_SECONDS * MS_PER_SECOND,
  retry: { maximumAttempts: PLAN_RUN_FAIL_ATTEMPTS },
});

/** A step's spawn calls, split into plan-run calls and real sub-agent spawns (each in order). */
export interface SplitSpawns {
  planRuns: SpawnCall[];
  spawns: SpawnCall[];
}

/**
 * Split a step's spawn calls by isPlanRunCall.
 * @param calls - the step's spawn calls.
 * @returns the plan-run calls and the remaining spawns, each in call order.
 */
export function splitPlanRuns(calls: SpawnCall[]): SplitSpawns {
  return {
    planRuns: calls.filter((call) => isPlanRunCall(call)),
    spawns: calls.filter((call) => !isPlanRunCall(call)),
  };
}

/** Fail the run row; a failure of this activity is swallowed (the store ages a live run out). */
async function failRun(input: TaskWorkflowInput, runId: string, error: string): Promise<void> {
  try {
    await failActs[PLAN_RUN_FAIL_ACTIVITY]({ userId: input.userId, runId, error });
  } catch (failure) {
    if (isCancellation(failure)) throw failure;
  }
}

/** The tool result of a finished run; an empty taint list is left out. */
function resultBlock(toolUseId: string, out: RunPlanRunResult): ToolResultModelBlock {
  const taint = out.taint.length === 0 ? {} : { taint: out.taint };
  return {
    type: 'tool_result',
    toolUseId,
    content: out.content,
    ...taint,
    isError: out.isError ?? false,
  };
}

/**
 * Run one plan-run call. A run that failed after its last attempt (or timed out) fails its row
 * and answers PLAN_RUN_FAILED_TEXT; a cancelled one fails its row (not cancellable) and rethrows.
 */
async function runOne(input: TaskWorkflowInput, call: SpawnCall): Promise<ToolResultModelBlock> {
  const runId = call.planRun?.runId ?? '';
  const args = { userId: input.userId, taskId: input.taskId, parentAgentId: input.ownerAgentId };
  try {
    return resultBlock(call.toolUseId, await runActs[PLAN_RUN_ACTIVITY]({ ...args, runId }));
  } catch (error) {
    if (isCancellation(error)) {
      await CancellationScope.nonCancellable(() => failRun(input, runId, 'cancelled'));
      throw error;
    }
    await failRun(input, runId, 'activity_failed');
    return {
      type: 'tool_result',
      toolUseId: call.toolUseId,
      content: PLAN_RUN_FAILED_TEXT,
      isError: true,
    };
  }
}

/**
 * Run every plan-run call concurrently. Every run settles (and fails its row when it must) before
 * the first cancellation is rethrown.
 * @param input - the coordinator's task input.
 * @param calls - the plan-run calls of the step.
 * @returns one tool_result per call, in call order.
 */
export async function runPlanRuns(
  input: TaskWorkflowInput,
  calls: SpawnCall[],
): Promise<ToolResultModelBlock[]> {
  const settled = await Promise.allSettled(calls.map((call) => runOne(input, call)));
  return settled.map((s) => {
    if (s.status === 'rejected') throw s.reason;
    return s.value;
  });
}
