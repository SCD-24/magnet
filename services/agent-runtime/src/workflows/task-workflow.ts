import { proxyActivities } from '@temporalio/workflow';
import { AGENT_RUNTIME_QUEUE, AGENT_WORKER_QUEUE, EVENT_TYPES } from '@magnet/runtime-contracts';
import type {
  RuntimeActivities,
  TaskWorkflowInput,
  WorkerActivities,
} from '@magnet/runtime-contracts';

const RUNTIME_MAX_ATTEMPTS = 5;
const WORKER_MAX_ATTEMPTS = 3;

const runtime = proxyActivities<RuntimeActivities>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: RUNTIME_MAX_ATTEMPTS },
});

const worker = proxyActivities<WorkerActivities>({
  taskQueue: AGENT_WORKER_QUEUE,
  startToCloseTimeout: '2m',
  retry: { maximumAttempts: WORKER_MAX_ATTEMPTS },
});

async function runStep(input: TaskWorkflowInput): Promise<{ replyEventId: string }> {
  const { taskId, userId, ownerAgentId, threadId, userText } = input;
  await runtime.setTaskStatus({ userId, taskId, status: 'running' });
  const built = await runtime.buildContext({ userId, agentId: ownerAgentId, threadId });
  const reply = await worker.runAgentStep({
    taskId,
    userId,
    agentId: ownerAgentId,
    threadId,
    userText,
    instructions: built.instructions,
    modelClass: built.modelClass,
    context: built.context,
    tools: built.tools,
    definitionVersion: built.definitionVersion,
  });
  if (reply.kind !== 'replied') {
    throw new Error('approval waits are not supported yet');
  }
  await runtime.setTaskStatus({ userId, taskId, status: 'done' });
  await runtime.appendTaskEvent({
    taskId,
    userId,
    type: EVENT_TYPES.taskCompleted,
    payload: { taskId, threadId, replyEventId: reply.replyEventId },
  });
  return { replyEventId: reply.replyEventId };
}

async function recordFailure(input: TaskWorkflowInput, error: string): Promise<void> {
  const { taskId, userId, threadId } = input;
  await runtime.setTaskStatus({ userId, taskId, status: 'failed', error });
  await runtime.appendTaskEvent({
    taskId,
    userId,
    type: EVENT_TYPES.taskFailed,
    payload: { taskId, threadId, error },
  });
}

/**
 * Durable per-task workflow. Must remain deterministic: no node imports.
 * @param input - task workflow input.
 * @returns the id of the agent.reply event.
 */
export async function taskWorkflow(input: TaskWorkflowInput): Promise<{ replyEventId: string }> {
  try {
    return await runStep(input);
  } catch (error) {
    await recordFailure(input, error instanceof Error ? error.message : String(error));
    throw error;
  }
}
