import { WorkflowNotFoundError } from '@temporalio/client';
import type { RoutingDeps } from './routing.js';

/**
 * What a cancel request came to: `requested` (Temporal accepted it), `gone` (no such running
 * workflow: it never started or already closed), `failed` (any other error, logged, not retried)
 * or `unsupported` (the Temporal client cannot cancel).
 */
export type CancelOutcome = 'requested' | 'gone' | 'failed' | 'unsupported';

/** A signal sent to the workflow just before the cancel request. */
export interface CancelSignal {
  name: string;
  arg: unknown;
}

/**
 * Request cancellation of a workflow, optionally signalling it first. Failures are logged as
 * `<logPrefix>.no_canceller` / `<logPrefix>.cancel_failed` and never thrown.
 * @param deps - routing dependencies (Temporal client and logger).
 * @param workflowId - the workflow to cancel.
 * @param logPrefix - event-name prefix of the log lines.
 * @param signal - signal to send before cancelling, if any.
 * @returns what came of the request.
 */
export async function cancelWorkflow(
  deps: Pick<RoutingDeps, 'temporal' | 'logger'>,
  workflowId: string,
  logPrefix: string,
  signal?: CancelSignal,
): Promise<CancelOutcome> {
  const handle = deps.temporal.workflow.getHandle?.(workflowId);
  if (handle?.cancel === undefined) {
    deps.logger.warn({ event: `${logPrefix}.no_canceller`, workflowId }, 'cannot cancel');
    return 'unsupported';
  }
  try {
    if (signal !== undefined) await handle.signal(signal.name, signal.arg);
    await handle.cancel();
    return 'requested';
  } catch (error) {
    // A workflow that already ended has nothing to cancel; anything else is logged, not retried.
    deps.logger.warn(
      { event: `${logPrefix}.cancel_failed`, workflowId, err: String(error) },
      'cancel',
    );
    return error instanceof WorkflowNotFoundError ? 'gone' : 'failed';
  }
}
