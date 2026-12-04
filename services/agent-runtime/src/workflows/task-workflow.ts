import { ApplicationFailure, CancellationScope, log, proxyActivities } from '@temporalio/workflow';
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
import { deliverApprovals, deliverBlocker, deliverReply } from './task-delivery.js';
import { toStepInput } from './step-input.js';
import { waitForTurn } from './turn-wait.js';

export type { ChannelTaskInput } from '../delivery-types.js';
export { notificationDigestWorkflow } from './notification-digest.js';
export { compactThread } from './compact-thread.js';

const RUNTIME_MAX_ATTEMPTS = 5;
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
/** Silence after which Temporal treats a running agent step as lost and retries it. */
const WORKER_HEARTBEAT_SECONDS = 30;
/**
 * Longest one agent step may run. A step may stream a model reply up to the gateway's
 * 65536-token output ceiling, which takes minutes. The heartbeat above still catches a lost
 * worker within seconds, so this only bounds genuinely slow live steps.
 */
const WORKER_STEP_MAX_MINUTES = 30;
/** Max worker resumes per task (approval waits and send_agent_message rounds together). */
const MAX_STEP_ROUNDS = 32;

// No scheduleToStartTimeout here: this workflow runs on the same agent-runtime worker that polls
// AGENT_RUNTIME_QUEUE, so if nobody polls it the workflow is stalled too and a timeout could not
// record anything. Waiting lets the task resume once agent-runtime is back.
const runtime = proxyActivities<RuntimeActivities>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: RUNTIME_MAX_ATTEMPTS },
});

// Same options as `runtime`; only a 'delegations' step calls these, and a task that spawned
// sub-agents ends them on the way out.
const delegation = proxyActivities<
  DelegationActivities & Required<Pick<RuntimeActivities, 'endSubAgents'>>
>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: RUNTIME_MAX_ATTEMPTS },
});

// agent-worker is a separate service: if none polls AGENT_WORKER_QUEUE, the step would wait
// forever and the chat would show 'working' forever (#234). A schedule-to-start timeout (never
// retried by Temporal) fails the step instead, and taskWorkflow records task.failed.
const worker = proxyActivities<WorkerActivities>({
  taskQueue: AGENT_WORKER_QUEUE,
  scheduleToStartTimeout: WORKER_SCHEDULE_TO_START_SECONDS * MS_PER_SECOND,
  startToCloseTimeout: WORKER_STEP_MAX_MINUTES * SECONDS_PER_MINUTE * MS_PER_SECOND,
  // A step heartbeats its checkpoint while it runs (#270): a worker that goes silent is retried
  // within this time instead of waiting out the whole start-to-close timeout.
  heartbeatTimeout: WORKER_HEARTBEAT_SECONDS * MS_PER_SECOND,
  // Exponential backoff from the last checkpoint; only a transient provider failure gets all (#844).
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
  // Nobody is attending a routine run: an approval nobody answered in time fails the task.
  if (!resolved && input.unattended === true) {
    // The Guard's reason codes for the ASKs travel as a detail, so task.failed can say why (#860 G2).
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

/**
 * Send the step's agent messages. A call the Guard ASKs about suspends the task with the
 * step's other approvals, then is retried once under the same request id (idempotent).
 * @returns the step state to resume with, carrying one tool_result per message call.
 */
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

/** Counter of approval waits; throws once MAX_APPROVAL_WAITS is exceeded. */
function waitCounter(): () => void {
  let waits = 0;
  return () => {
    // A plain Error would only fail the workflow task (retried forever); this fails the workflow.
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
/** What a delegations step asks of, or tells, the workflow's own state. */
type Hooks = Pick<DelegationDeps, 'onSpawn' | 'toldCancel'>;

/** The task workflow's activities and waits, as a delegations step uses them. */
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

/**
 * Wait out a suspension other than a control wait (none for 'continue'); returns the state to
 * resume it with.
 */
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
  // A kind this workflow does not know must not be waited on as an approval.
  if (result.kind !== 'awaiting_approval') {
    throw ApplicationFailure.nonRetryable(`unknown_step_result: ${(result as Suspension).kind}`);
  }
  countWait();
  await deliverApprovals(input, result.approvalIds);
  await awaitApprovals(input, result.approvalIds, approvals, result.approvalReasons);
  return result.state;
}

/**
 * Run the step, suspending on approvals until it ends; returns the reply event id, or undefined
 * when the step ended silently (a room turn with nothing to say).
 */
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

/** What the task workflow returns: the agent.reply id, absent when the task ended silently. */
type TaskResult = { replyEventId?: string };

/** Mark the task done and record task.completed; a silent task has no reply to deliver. */
async function complete(input: ChannelTaskInput, replyEventId?: string): Promise<TaskResult> {
  const { taskId, userId, threadId } = input;
  const reply = replyEventId === undefined ? {} : { replyEventId };
  await runtime.setTaskStatus({ userId, taskId, status: 'done' });
  const payload: TaskCompletedPayload = { taskId, threadId, ...reply };
  await runtime.appendTaskEvent({ taskId, userId, type: EVENT_TYPES.taskCompleted, payload });
  if (replyEventId !== undefined) await deliverReply(input, replyEventId);
  return reply;
}

/** Run the task's step until it ends; returns its reply event id (undefined: it ended silently). */
async function runStep(
  input: ChannelTaskInput,
  approvals: ApprovalWaiter,
  control: ControlWaiter,
  questions: QuestionWaiter,
  hooks: Hooks,
): Promise<string | undefined> {
  const { taskId, userId, ownerAgentId, threadId } = input;
  await waitForTurn({ userId, taskId });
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

/**
 * End the task's sub-agents; survives cancellation. A cleanup that fails (retries exhausted) is
 * logged and never thrown: thrown from the workflow's `finally` it would replace the task's own
 * result, and a task that replied would be reported to its parent as failed.
 */
async function endSpawned(input: TaskWorkflowInput): Promise<void> {
  const { userId, taskId } = input;
  try {
    await CancellationScope.nonCancellable(() => delegation.endSubAgents({ userId, taskId }));
  } catch (error) {
    log.error('sub_agents.end_failed', { taskId, err: String(error) });
  }
}

/** Record `error` as the task's failure and tell the origin channel; throws `error` on. */
async function failTask(input: ChannelTaskInput, error: unknown): Promise<never> {
  const failure = failureReason(error);
  await recordFailure(input, failure);
  await deliverBlocker(input, error instanceof Error ? failure.message : undefined);
  throw error;
}

/** Complete a task whose reply beat a user cancel (uncancellable); a failure fails the task. */
function finishCancelled(input: ChannelTaskInput, replyEventId?: string): Promise<TaskResult> {
  return CancellationScope.nonCancellable(() =>
    complete(input, replyEventId).catch((error: unknown) => failTask(input, error)),
  );
}

/**
 * End a task whose run threw. A cancel that came with its reason ends as cancelled: no task.failed
 * and no blocker. One whose step committed its reply first is a no-op: the task completes as if
 * never cancelled. Anything else is recorded as the task's failure.
 * @returns the completed task's result; otherwise throws `error` on.
 */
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

/**
 * Durable per-task workflow. Must remain deterministic: no node imports.
 * @param input - task workflow input.
 * @returns the id of the agent.reply event; absent when the task ended silently.
 */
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
    // The step committed its end: a user cancel landing from here on is a no-op.
    return await shieldFromUserCancel(cancel, () => complete(input, replyEventId));
  } catch (error) {
    return await endThrown(input, cancel, error);
  } finally {
    // Whatever ended the task, no sub-agent may stay running; cleanup survives cancellation.
    if (spawned) await endSpawned(input);
  }
}
