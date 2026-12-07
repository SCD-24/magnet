/*
 * What the task workflow does on its way out, whatever ended it. Workflow code: deterministic, no
 * node imports.
 */
import { CancellationScope, log, patched, proxyActivities } from '@temporalio/workflow';
import { AGENT_RUNTIME_QUEUE } from '@magnet/runtime-contracts';
import type { RuntimeActivities, TaskWorkflowInput } from '@magnet/runtime-contracts';
import type { ScratchActivities } from '../task-scratch-activity.js';

/** Gate: histories recorded before the scratch clear replay without it. */
export const TASK_SCRATCH_CLEAR_PATCH = 'task-scratch-clear-v1';

const CLEAR_MAX_ATTEMPTS = 3;

// Tightly bounded: the task has already ended, and its workflow must not stay open for a folder.
const scratch = proxyActivities<ScratchActivities>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '15s',
  scheduleToCloseTimeout: '1m',
  retry: { maximumAttempts: CLEAR_MAX_ATTEMPTS },
});

type EndSubAgents = NonNullable<RuntimeActivities['endSubAgents']>;

/**
 * End the task's sub-agents; survives cancellation. A cleanup that fails (retries exhausted) is
 * logged and never thrown: thrown from the workflow's `finally` it would replace the task's own
 * result, and a task that replied would be reported to its parent as failed.
 */
async function endSpawned(input: TaskWorkflowInput, endSubAgents: EndSubAgents): Promise<void> {
  const { userId, taskId } = input;
  try {
    await CancellationScope.nonCancellable(() => endSubAgents({ userId, taskId }));
  } catch (error) {
    log.error('sub_agents.end_failed', { taskId, err: String(error) });
  }
}

/**
 * Wipe the task's scratch folder; survives cancellation and, like endSpawned, never throws. A
 * sub-agent's task has its own id and clears its own folder when its own workflow ends.
 */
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

/**
 * Clean up after a task that ended, however it ended: first its sub-agents, then its scratch
 * folder. Never throws.
 * @param input - task workflow input.
 * @param endSubAgents - the endSubAgents activity; unset when the task spawned no sub-agent.
 */
export async function cleanUpTask(
  input: TaskWorkflowInput,
  endSubAgents?: EndSubAgents,
): Promise<void> {
  if (endSubAgents !== undefined) await endSpawned(input, endSubAgents);
  await clearScratch(input);
}
