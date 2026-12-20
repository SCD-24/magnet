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

export const TASK_CANCEL_SIGNAL = 'taskCancelReason';

export const TASK_USER_CANCEL_PATCH = 'task-user-cancel-v1';

export const TASK_USER_CANCEL_V2_PATCH = 'task-user-cancel-v2';

export const TASK_CANCEL_UNTOLD_PATCH = 'task-cancel-untold-v1';

export interface TaskCancelSignal {
  reason: TaskCancelReason;
}

const UNLIMITED_ATTEMPTS = 0;
const cancelReason = defineSignal<[TaskCancelSignal]>(TASK_CANCEL_SIGNAL);
const KNOWN_REASONS: ReadonlySet<string> = new Set(TASK_CANCEL_REASONS);

export interface CancelReasonHolder {
  reason(): TaskCancelReason | undefined;
}

export function installCancelReasonHandler(): CancelReasonHolder {
  let received: TaskCancelReason | undefined;
  setHandler(cancelReason, ({ reason }) => {
    if (received === undefined && KNOWN_REASONS.has(reason)) received = reason;
  });
  return { reason: () => received };
}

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

export type CancelEnd =
  { kind: 'failure' } | { kind: 'cancelled' } | { kind: 'finish'; replyEventId?: string };

function untoldReason(): TaskCancelReason | undefined {
  if (workflowInfo().parent === undefined || !patched(TASK_CANCEL_UNTOLD_PATCH)) return undefined;
  return 'parent_cancelled';
}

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

function stopsCompletion(reason: TaskCancelReason | undefined): boolean {
  return reason === undefined || reason === 'agent_deleted';
}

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
