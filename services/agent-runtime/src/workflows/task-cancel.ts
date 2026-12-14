import {
  CancellationScope,
  defineSignal,
  isCancellation,
  patched,
  proxyActivities,
  setHandler,
  workflowInfo,
} from '@temporalio/workflow';
import { AGENT_RUNTIME_QUEUE, TASK_CANCEL_REASONS } from '@magnet/runtime-contracts';
import type { TaskCancelActivities, TaskCancelOutcome } from '../task-cancel-record.js';
import {
  CANCEL_RECORD_INITIAL_INTERVAL,
  CANCEL_RECORD_MAXIMUM_INTERVAL,
} from './task-cancel-retry.js';
import type {
  TaskCancelledPayload,
  TaskCancelReason,
  TaskWorkflowInput,
} from '@magnet/runtime-contracts';

/**
 * Signal a canceller sends just before it cancels a task workflow, naming why. Only a workflow
 * that got it records the task as cancelled. A cancel without it records a child task (one a
 * parent started) as cancelled by its parent (TASK_CANCEL_UNTOLD_PATCH); a top-level task so
 * cancelled (a deleted agent) leaves its status to whoever cancelled it.
 */
export const TASK_CANCEL_SIGNAL = 'taskCancelReason';

/** Gate: workflows that ran before cancel recording existed replay without it. */
export const TASK_USER_CANCEL_PATCH = 'task-user-cancel-v1';

/**
 * Gate: a user cancel that loses the race to the step's committed reply is a no-op (the task
 * finishes normally). Workflows from before it replay with the cancel always winning.
 */
export const TASK_USER_CANCEL_V2_PATCH = 'task-user-cancel-v2';

/**
 * Gate: a child task workflow cancelled without a reason (at its parent's delegation wait limit,
 * or by a parent that closed) records its task as cancelled too. Workflows from before it replay
 * as they ran: the failure write threw inside the cancelled scope and the task stayed 'running'.
 */
export const TASK_CANCEL_UNTOLD_PATCH = 'task-cancel-untold-v1';

/**
 * Gate: a top-level task workflow cancelled without a reason (e.g. a user cancel whose reason
 * signal failed transiently) still records its task as cancelled instead of falling into the
 * cancelled failure scope and leaving the task 'running'.
 */
export const TASK_CANCEL_UNTOLD_TOP_PATCH = 'task-cancel-untold-top-v1';

/** Argument of TASK_CANCEL_SIGNAL. */
export interface TaskCancelSignal {
  reason: TaskCancelReason;
}

/** Temporal's "no maximum": a cancel record is retried until it lands. */
const UNLIMITED_ATTEMPTS = 0;
const cancelReason = defineSignal<[TaskCancelSignal]>(TASK_CANCEL_SIGNAL);
const KNOWN_REASONS: ReadonlySet<string> = new Set(TASK_CANCEL_REASONS);

/** The reason a task workflow was told it is being cancelled, if it was told. */
export interface CancelReasonHolder {
  reason(): TaskCancelReason | undefined;
}

/**
 * Install the TASK_CANCEL_SIGNAL handler. Call at workflow start; the first known reason wins.
 * @returns a holder of the received reason.
 */
export function installCancelReasonHandler(): CancelReasonHolder {
  let received: TaskCancelReason | undefined;
  setHandler(cancelReason, ({ reason }) => {
    if (received === undefined && KNOWN_REASONS.has(reason)) received = reason;
  });
  return { reason: () => received };
}

/**
 * Write status 'cancelled' and task.cancelled, only while the task is unfinished and its step has
 * not committed its end: a task that already finished, or whose reply won the race, is left as it
 * is. Survives the cancellation. Retried with backoff and no attempt limit, so a record that keeps
 * failing never leaves the task 'running' behind an ended workflow.
 * @returns what the cancel did to the task.
 */
function recordCancelled(
  input: TaskWorkflowInput,
  reason: TaskCancelReason,
): Promise<TaskCancelOutcome> {
  const { taskId, userId, threadId, ownerAgentId } = input;
  const runtime = proxyActivities<TaskCancelActivities>({
    taskQueue: AGENT_RUNTIME_QUEUE,
    startToCloseTimeout: '30s',
    retry: {
      maximumAttempts: UNLIMITED_ATTEMPTS,
      initialInterval: CANCEL_RECORD_INITIAL_INTERVAL,
      maximumInterval: CANCEL_RECORD_MAXIMUM_INTERVAL,
    },
  });
  const payload: TaskCancelledPayload = { taskId, agentId: ownerAgentId, threadId, reason };
  return CancellationScope.nonCancellable(() =>
    runtime.recordTaskCancelled({ userId, taskId, payload }),
  );
}

/**
 * How a task whose run threw ends: `failure` (not a user cancel: the failure path), `cancelled`
 * (the cancel stands: no task.failed, no blocker), or `finish` (the step committed its end before
 * the cancel, which is a no-op: complete the task normally with that end).
 */
export type CancelEnd =
  { kind: 'failure' } | { kind: 'cancelled' } | { kind: 'finish'; replyEventId?: string };

/**
 * The reason to record for a cancellation nobody told the task about. A child task (delegate,
 * sub-agent) was cancelled with its parent or at the delegation wait limit (`parent_cancelled`,
 * TASK_CANCEL_UNTOLD_PATCH). A top-level task cancelled without a signal (e.g. a transient signal
 * failure before `handle.cancel()`) records `user` (TASK_CANCEL_UNTOLD_TOP_PATCH) so its row is
 * never left stuck in `running`. Workflows started before each patch replay unchanged.
 */
function untoldReason(): TaskCancelReason | undefined {
  if (workflowInfo().parent !== undefined) {
    return patched(TASK_CANCEL_UNTOLD_PATCH) ? 'parent_cancelled' : undefined;
  }
  return patched(TASK_CANCEL_UNTOLD_TOP_PATCH) ? 'user' : undefined;
}

/**
 * When `error` is the cancellation of a task, record the task as cancelled unless it already
 * finished or its step's reply committed first, and say how it ends. The reason is the one the
 * task was told, else the one its canceller implies (untoldReason). Without it the end is the
 * failure path, whose writes are scheduled from the cancelled scope and rejected before they run:
 * the task would stay 'running' behind an ended workflow (#1476).
 * @param input - task input.
 * @param holder - the received cancel reason.
 * @param error - what ended the task's run.
 * @returns how the task ends.
 */
export async function cancelEnd(
  input: TaskWorkflowInput,
  holder: CancelReasonHolder,
  error: unknown,
): Promise<CancelEnd> {
  if (!isCancellation(error)) return { kind: 'failure' };
  const reason = holder.reason() ?? untoldReason();
  if (reason === undefined) return { kind: 'failure' };
  if (!patched(TASK_USER_CANCEL_PATCH)) return { kind: 'failure' };
  const replyWins = patched(TASK_USER_CANCEL_V2_PATCH);
  const outcome = await recordCancelled(input, reason);
  if (!replyWins) return { kind: 'cancelled' };
  if (outcome.kind === 'replied') return { kind: 'finish', replyEventId: outcome.replyEventId };
  return outcome.kind === 'silent' ? { kind: 'finish' } : { kind: 'cancelled' };
}

/** Whether a cancel reason should still stop post-commit completion (unknown or deleted agent). */
function stopsCompletion(reason: TaskCancelReason | undefined): boolean {
  return reason === undefined || reason === 'agent_deleted';
}

/**
 * Complete a task whose step committed its end. A user cancel landing now is a no-op (the reply
 * won), so `fn` is shielded from it; any other cancel (a deleted agent or untold cancel) still
 * stops it as before. Workflows from before TASK_USER_CANCEL_V2_PATCH run it unshielded.
 * @param holder - the received cancel reason.
 * @param fn - the completion.
 * @returns what `fn` returned.
 */
export function shieldFromUserCancel<T>(
  holder: CancelReasonHolder,
  fn: () => Promise<T>,
): Promise<T> {
  const outer = CancellationScope.current();
  if (outer.consideredCancelled && stopsCompletion(holder.reason())) return fn();
  if (!patched(TASK_USER_CANCEL_V2_PATCH)) return fn();
  return CancellationScope.nonCancellable(() => {
    const inner = new CancellationScope();
    void outer.cancelRequested.catch(() => {
      if (stopsCompletion(holder.reason())) inner.cancel();
    });
    return inner.run(fn);
  });
}
