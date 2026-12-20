import { CancellationScope, log, patched, proxyActivities } from '@temporalio/workflow';
import { AGENT_RUNTIME_QUEUE } from '@magnet/runtime-contracts';
import type { RuntimeActivities, TaskWorkflowInput } from '@magnet/runtime-contracts';
import type { ScratchActivities } from '../task-scratch-activity.js';

export const TASK_SCRATCH_CLEAR_PATCH = 'task-scratch-clear-v1';

const CLEAR_MAX_ATTEMPTS = 3;

const scratch = proxyActivities<ScratchActivities>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '15s',
  scheduleToCloseTimeout: '1m',
  retry: { maximumAttempts: CLEAR_MAX_ATTEMPTS },
});

type EndSubAgents = NonNullable<RuntimeActivities['endSubAgents']>;

async function endSpawned(input: TaskWorkflowInput, endSubAgents: EndSubAgents): Promise<void> {
  const { userId, taskId } = input;
  try {
    await CancellationScope.nonCancellable(() => endSubAgents({ userId, taskId }));
  } catch (error) {
    log.error('sub_agents.end_failed', { taskId, err: String(error) });
  }
}

async function clearScratch(input: TaskWorkflowInput): Promise<void> {
  if (!patched(TASK_SCRATCH_CLEAR_PATCH)) return;
  const { userId, taskId, ownerAgentId: agentId } = input;
  try {
    await CancellationScope.nonCancellable(() =>
      scratch.clearTaskScratch({ userId, agentId, taskId }),
    );
  } catch (error) {
    log.error('task_scratch.clear_failed', { taskId, agentId, err: String(error) });
  }
}

export async function cleanUpTask(
  input: TaskWorkflowInput,
  endSubAgents?: EndSubAgents,
): Promise<void> {
  if (endSubAgents !== undefined) await endSpawned(input, endSubAgents);
  await clearScratch(input);
}
