import { ApplicationFailure, proxyActivities } from '@temporalio/workflow';
import {
  AGENT_RUNTIME_QUEUE,
  AGENT_WORKER_QUEUE,
  EVENT_TYPES,
  MAX_APPROVAL_WAITS,
} from '@magnet/runtime-contracts';
import type {
  RunAgentStepInput,
  RuntimeActivities,
  StepState,
  TaskWorkflowInput,
  WorkerActivities,
} from '@magnet/runtime-contracts';
import { installApprovalHandler } from './approval-wait.js';
import type { ApprovalWaiter } from './approval-wait.js';
import type { ChannelTaskInput } from '../delivery-types.js';
import { deliverApprovals, deliverBlocker, deliverReply } from './task-delivery.js';

export type { ChannelTaskInput } from '../delivery-types.js';
export { notificationDigestWorkflow } from './notification-digest.js';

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

async function awaitApprovals(
  input: TaskWorkflowInput,
  ids: string[],
  approvals: ApprovalWaiter,
): Promise<void> {
  const { taskId, userId } = input;
  await runtime.setTaskStatus({ userId, taskId, status: 'awaiting_approval' });
  await approvals.waitForApprovals(ids);
  await runtime.setTaskStatus({ userId, taskId, status: 'running' });
}

/** Run the step, suspending on approvals until it replies; returns the reply event id. */
async function stepUntilReply(
  input: ChannelTaskInput,
  base: RunAgentStepInput,
  approvals: ApprovalWaiter,
): Promise<string> {
  let resume: StepState | undefined;
  for (let waits = 0; ; waits += 1) {
    const result = await worker.runAgentStep(resume === undefined ? base : { ...base, resume });
    if (result.kind === 'replied') return result.replyEventId;
    // A plain Error would only fail the workflow task (retried forever); this fails the workflow.
    if (waits >= MAX_APPROVAL_WAITS) {
      throw ApplicationFailure.nonRetryable('too_many_approval_waits');
    }
    await deliverApprovals(input, result.approvalIds);
    await awaitApprovals(input, result.approvalIds, approvals);
    resume = result.state;
  }
}

/** Step input from the task and its built context; `model` only when the definition pins one. */
function toStepInput(
  input: TaskWorkflowInput,
  built: Awaited<ReturnType<typeof runtime.buildContext>>,
) {
  const { taskId, userId, ownerAgentId, threadId, userText } = input;
  const { instructions, modelClass, context, tools, definitionVersion, model } = built;
  return {
    ...{ taskId, userId, agentId: ownerAgentId, threadId, userText },
    ...{ instructions, modelClass, context, tools, definitionVersion },
    ...(model === undefined ? {} : { model }),
  };
}

async function runStep(
  input: ChannelTaskInput,
  approvals: ApprovalWaiter,
): Promise<{ replyEventId: string }> {
  const { taskId, userId, ownerAgentId, threadId } = input;
  await runtime.setTaskStatus({ userId, taskId, status: 'running' });
  const built = await runtime.buildContext({ userId, agentId: ownerAgentId, threadId });
  const step = toStepInput(input, built);
  const replyEventId = await stepUntilReply(input, step, approvals);
  await runtime.setTaskStatus({ userId, taskId, status: 'done' });
  await runtime.appendTaskEvent({
    taskId,
    userId,
    type: EVENT_TYPES.taskCompleted,
    payload: { taskId, threadId, replyEventId },
  });
  await deliverReply(input, replyEventId);
  return { replyEventId };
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
export async function taskWorkflow(input: ChannelTaskInput): Promise<{ replyEventId: string }> {
  const approvals = installApprovalHandler();
  try {
    return await runStep(input, approvals);
  } catch (error) {
    await recordFailure(input, error instanceof Error ? error.message : String(error));
    await deliverBlocker(input);
    throw error;
  }
}
