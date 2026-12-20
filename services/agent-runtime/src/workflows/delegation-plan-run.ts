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

const runActs = proxyActivities<RunActivity>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: PLAN_RUN_START_TO_CLOSE_MINUTES * SECONDS_PER_MINUTE * MS_PER_SECOND,
  heartbeatTimeout: PLAN_RUN_HEARTBEAT_SECONDS * MS_PER_SECOND,
  retry: { maximumAttempts: PLAN_RUN_ATTEMPTS },
});

const failActs = proxyActivities<FailActivity>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: PLAN_RUN_FAIL_START_TO_CLOSE_SECONDS * MS_PER_SECOND,
  retry: { maximumAttempts: PLAN_RUN_FAIL_ATTEMPTS },
});

export interface SplitSpawns {
  planRuns: SpawnCall[];
  spawns: SpawnCall[];
}

export function splitPlanRuns(calls: SpawnCall[]): SplitSpawns {
  return {
    planRuns: calls.filter((call) => isPlanRunCall(call)),
    spawns: calls.filter((call) => !isPlanRunCall(call)),
  };
}

async function failRun(input: TaskWorkflowInput, runId: string, error: string): Promise<void> {
  try {
    await failActs[PLAN_RUN_FAIL_ACTIVITY]({ userId: input.userId, runId, error });
  } catch (failure) {
    if (isCancellation(failure)) throw failure;
  }
}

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
