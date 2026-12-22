import { ApplicationFailure, CancellationScope, proxyActivities } from '@temporalio/workflow';
import {
  AGENT_RUNTIME_QUEUE,
  AGENT_WORKER_QUEUE,
  APPROVAL_EXPIRED_ERROR,
  EVENT_TYPES,
  MAX_APPROVAL_WAITS,
  POLICY_REASONS_DETAIL,
  policyReasonsOf,
  STEP_RETRY_POLICY,
} from '@magnet/runtime-contracts';
import type {
  AgentMessageCall,
  PolicyReasonsField,
  RunAgentStepInput,
  RuntimeActivities,
  SendAgentMessageResult,
  StepResult,
  StepState,
  TaskCompletedPayload,
  TaskFailedPayload,
  TaskWorkflowInput,
  ToolResultModelBlock,
  WorkerActivities,
} from '@magnet/runtime-contracts';
import { installApprovalHandler } from './approval-wait.js';
import type { ApprovalWaiter } from './approval-wait.js';
import { installQuestionHandler, resumeAfterQuestion } from './question-wait.js';
import type { QuestionWaiter } from './question-wait.js';
import { installControlHandler, resumeAfterControl, resumeParkedControl } from './control-wait.js';
import type { ControlWaiter } from './control-wait.js';
import { APPROVAL_NOT_GRANTED_TEXT, runDelegations } from './delegation-wait.js';
import type { DelegationActivities, DelegationDeps } from './delegation-wait.js';
import type { ChannelTaskInput } from '../delivery-types.js';
import { failureReason, WORKER_SCHEDULE_TO_START_SECONDS } from './failure-reason.js';
import type { TaskFailure } from './failure-reason.js';
import { cancelEnd, installCancelReasonHandler, shieldFromUserCancel } from './task-cancel.js';
import type { CancelReasonHolder } from './task-cancel.js';
import { cleanUpTask } from './task-cleanup.js';
import { deliverApprovals, deliverBlocker, deliverReply } from './task-delivery.js';
import { toStepInput } from './step-input.js';
import { waitForTurn } from './turn-wait.js';

export type { ChannelTaskInput } from '../delivery-types.js';
export { notificationDigestWorkflow } from './notification-digest.js';
export { compactThread } from './compact-thread.js';

const RUNTIME_MAX_ATTEMPTS = 5;
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const WORKER_HEARTBEAT_SECONDS = 30;
const WORKER_STEP_MAX_MINUTES = 30;
const MAX_STEP_ROUNDS = 32;

const runtime = proxyActivities<RuntimeActivities>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: RUNTIME_MAX_ATTEMPTS },
});

const delegation = proxyActivities<
  DelegationActivities & Required<Pick<RuntimeActivities, 'endSubAgents'>>
>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: RUNTIME_MAX_ATTEMPTS },
});

const worker = proxyActivities<WorkerActivities>({
  taskQueue: AGENT_WORKER_QUEUE,
  scheduleToStartTimeout: WORKER_SCHEDULE_TO_START_SECONDS * MS_PER_SECOND,
  startToCloseTimeout: WORKER_STEP_MAX_MINUTES * SECONDS_PER_MINUTE * MS_PER_SECOND,
  heartbeatTimeout: WORKER_HEARTBEAT_SECONDS * MS_PER_SECOND,
  retry: { ...STEP_RETRY_POLICY },
});

async function awaitApprovals(
  input: TaskWorkflowInput,
  ids: string[],
  approvals: ApprovalWaiter,
  reasons: readonly string[] = [],
): Promise<void> {
  const { taskId, userId } = input;
  await runtime.setTaskStatus({ userId, taskId, status: 'awaiting_approval' });
  const resolved = await approvals.waitForApprovals(ids);
  if (!resolved && input.unattended === true) {
    const policyReasons = policyReasonsOf(reasons);
    const details = policyReasons.length > 0 ? [{ [POLICY_REASONS_DETAIL]: policyReasons }] : [];
    throw ApplicationFailure.nonRetryable(APPROVAL_EXPIRED_ERROR, undefined, ...details);
  }
  await runtime.setTaskStatus({ userId, taskId, status: 'running' });
}

function toolResult(toolUseId: string, content: string, isError: boolean): ToolResultModelBlock {
  return { type: 'tool_result', toolUseId, content, isError };
}

function messageResult(toolUseId: string, res: SendAgentMessageResult): ToolResultModelBlock {
  if (res.status === 'sent')
    return toolResult(toolUseId, `message sent (id ${res.messageId})`, false);
  if (res.status === 'rejected') return toolResult(toolUseId, res.error, true);
  return toolResult(toolUseId, APPROVAL_NOT_GRANTED_TEXT, true);
}

function sendOne(
  input: TaskWorkflowInput,
  base: RunAgentStepInput,
  call: AgentMessageCall,
): Promise<SendAgentMessageResult> {
  return runtime.sendAgentMessage({
    userId: input.userId,
    taskId: input.taskId,
    threadId: input.threadId,
    senderAgentId: input.ownerAgentId,
    definitionVersion: base.definitionVersion,
    requestId: call.requestId,
    input: call.input,
    ...(call.taint === undefined ? {} : { taint: call.taint }),
    ...(call.origin === undefined ? {} : { origin: call.origin }),
  });
}

type MessagesStep = Extract<StepResult, { kind: 'agent_messages' }>;

async function runMessages(
  input: ChannelTaskInput,
  base: RunAgentStepInput,
  step: MessagesStep,
  approvals: ApprovalWaiter,
  count: () => void,
): Promise<StepState> {
  const completed = [...(step.state.completed ?? [])];
  const asked: { call: AgentMessageCall; approvalId: string }[] = [];
  for (const call of step.calls) {
    const res = await sendOne(input, base, call);
    if (res.status === 'awaiting_approval') asked.push({ call, approvalId: res.approvalId });
    else completed.push(messageResult(call.toolUseId, res));
  }
  const ids = [...step.approvalIds, ...asked.map((a) => a.approvalId)];
  if (ids.length > 0) {
    count();
    await deliverApprovals(input, ids);
    await awaitApprovals(input, ids, approvals);
  }
  for (const { call } of asked) {
    completed.push(messageResult(call.toolUseId, await sendOne(input, base, call)));
  }
  return { ...step.state, completed };
}

function waitCounter(): () => void {
  let waits = 0;
  return () => {
    if (waits >= MAX_APPROVAL_WAITS) {
      throw ApplicationFailure.nonRetryable('too_many_approval_waits');
    }
    waits += 1;
  };
}

type Suspension = Exclude<StepResult, { kind: 'replied' | 'silent' }>;
type Waiters = {
  approvals: ApprovalWaiter;
  control: ControlWaiter;
  questions: QuestionWaiter;
  countWait: () => void;
  hooks: Hooks;
};
type Hooks = Pick<DelegationDeps, 'onSpawn' | 'toldCancel'>;

function delegationDeps(
  input: ChannelTaskInput,
  base: RunAgentStepInput,
  { approvals, countWait, hooks }: Waiters,
): DelegationDeps {
  const { userId, taskId } = input;
  return {
    acts: delegation,
    ...hooks,
    setTaskStatus: (status) => runtime.setTaskStatus({ userId, taskId, status }),
    runMessages: (step) => runMessages(input, base, step, approvals, countWait),
    waitApprovals: async (ids) => {
      countWait();
      await deliverApprovals(input, ids);
      await awaitApprovals(input, ids, approvals);
    },
  };
}

async function resumeState(
  input: ChannelTaskInput,
  base: RunAgentStepInput,
  result: Exclude<Suspension, { kind: 'awaiting_control' }>,
  waiters: Waiters,
): Promise<StepState> {
  const { approvals, countWait } = waiters;
  if (result.kind === 'continue') return result.state;
  if (result.kind === 'agent_messages') {
    return runMessages(input, base, result, approvals, countWait);
  }
  if (result.kind === 'delegations') {
    return runDelegations(input, base, result, delegationDeps(input, base, waiters));
  }
  if (result.kind === 'awaiting_question') {
    return resumeAfterQuestion(input, result, waiters.questions, countWait);
  }
  if (result.kind !== 'awaiting_approval') {
    throw ApplicationFailure.nonRetryable(`unknown_step_result: ${(result as Suspension).kind}`);
  }
  countWait();
  await deliverApprovals(input, result.approvalIds);
  await awaitApprovals(input, result.approvalIds, approvals, result.approvalReasons);
  return result.state;
}

async function stepUntilReply(
  input: ChannelTaskInput,
  base: RunAgentStepInput,
  approvals: ApprovalWaiter,
  control: ControlWaiter,
  questions: QuestionWaiter,
  hooks: Hooks,
): Promise<string | undefined> {
  let resume: StepState | undefined;
  const waiters = { approvals, control, questions, countWait: waitCounter(), hooks };
  let rounds = 0;
  while (rounds < MAX_STEP_ROUNDS) {
    control.reset();
    const result = await worker.runAgentStep(resume === undefined ? base : { ...base, resume });
    if (result.kind === 'replied') return result.replyEventId;
    if (result.kind === 'silent') return undefined;
    const resumed =
      result.kind === 'awaiting_control'
        ? await resumeAfterControl(input, control, result.state)
        : await resumeParkedControl(input, control, resumeState(input, base, result, waiters));
    if (resumed.usesRound) rounds += 1;
    resume = resumed.state;
  }
  throw ApplicationFailure.nonRetryable('too_many_step_rounds');
}

type TaskResult = { replyEventId?: string };

async function complete(input: ChannelTaskInput, replyEventId?: string): Promise<TaskResult> {
  const { taskId, userId, threadId } = input;
  const reply = replyEventId === undefined ? {} : { replyEventId };
  await runtime.setTaskStatus({ userId, taskId, status: 'done' });
  const payload: TaskCompletedPayload = { taskId, threadId, ...reply };
  await runtime.appendTaskEvent({ taskId, userId, type: EVENT_TYPES.taskCompleted, payload });
  if (replyEventId !== undefined) await deliverReply(input, replyEventId);
  return reply;
}

async function runStep(
  input: ChannelTaskInput,
  approvals: ApprovalWaiter,
  control: ControlWaiter,
  questions: QuestionWaiter,
  hooks: Hooks,
): Promise<string | undefined> {
  const { taskId, userId, ownerAgentId, threadId } = input;
  const skipTurnWait = input.side === true || input.mode === 'proactive';
  await waitForTurn({ userId, taskId, ...(skipTurnWait ? { skip: true } : {}) });
  await runtime.setTaskStatus({ userId, taskId, status: 'running' });
  const built = await runtime.buildContext({
    ...{ userId, agentId: ownerAgentId, threadId, taskId, query: input.userText },
    ...(input.unattended === true ? { unattended: true } : {}),
  });
  const step = toStepInput(input, built);
  return stepUntilReply(input, step, approvals, control, questions, hooks);
}

async function recordFailure(input: TaskWorkflowInput, failure: TaskFailure): Promise<void> {
  const { taskId, userId, threadId, ownerAgentId } = input;
  const error = failure.message;
  await runtime.setTaskStatus({ userId, taskId, status: 'failed', error });
  const payload: TaskFailedPayload & PolicyReasonsField = {
    taskId,
    threadId,
    agentId: ownerAgentId,
    error,
    code: failure.code,
    ...(failure.upstreamStatus === undefined ? {} : { upstreamStatus: failure.upstreamStatus }),
    ...(failure.policyReasons === undefined ? {} : { policyReasons: failure.policyReasons }),
  };
  await runtime.appendTaskEvent({ taskId, userId, type: EVENT_TYPES.taskFailed, payload });
}

async function failTask(input: ChannelTaskInput, error: unknown): Promise<never> {
  const failure = failureReason(error);
  await recordFailure(input, failure);
  await deliverBlocker(input, error instanceof Error ? failure.message : undefined);
  throw error;
}

function finishCancelled(input: ChannelTaskInput, replyEventId?: string): Promise<TaskResult> {
  return CancellationScope.nonCancellable(() =>
    complete(input, replyEventId).catch((error: unknown) => failTask(input, error)),
  );
}

async function endThrown(
  input: ChannelTaskInput,
  cancel: CancelReasonHolder,
  error: unknown,
): Promise<TaskResult> {
  const end = await cancelEnd(input, cancel, error);
  if (end.kind === 'finish') return finishCancelled(input, end.replyEventId);
  if (end.kind === 'cancelled') throw error;
  return failTask(input, error);
}

export async function taskWorkflow(input: ChannelTaskInput): Promise<TaskResult> {
  const approvals = installApprovalHandler();
  const control = installControlHandler();
  const questions = installQuestionHandler();
  const cancel = installCancelReasonHandler();
  let spawned = false;
  try {
    const replyEventId = await runStep(input, approvals, control, questions, {
      onSpawn: () => {
        spawned = true;
      },
      toldCancel: () => cancel.reason() !== undefined,
    });
    return await shieldFromUserCancel(cancel, () => complete(input, replyEventId));
  } catch (error) {
    return await endThrown(input, cancel, error);
  } finally {
    await cleanUpTask(input, spawned ? delegation.endSubAgents : undefined);
  }
}
