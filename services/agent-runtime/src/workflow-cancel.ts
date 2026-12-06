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
 * Send the reason signal. A failure other than "no such workflow" only costs the reason (the
 * workflow then records a generic cancel), so it is logged and the cancel still goes out.
 */
async function sendSignal(
  deps: Pick<RoutingDeps, 'logger'>,
  handle: { signal: (name: string, arg: unknown) => Promise<unknown> },
  workflowId: string,
  logPrefix: string,
  signal: CancelSignal,
): Promise<void> {
  try {
    await handle.signal(signal.name, signal.arg);
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) throw error;
    deps.logger.warn(
      { event: `${logPrefix}.signal_failed`, workflowId, err: String(error) },
      'signal failed, cancelling anyway',
    );
  }
}

/**
 * Request cancellation of a workflow, optionally signalling it first. Failures are logged as
 * `<logPrefix>.no_canceller` / `<logPrefix>.cancel_failed` and never thrown; a signal that
 * fails (not "no such workflow") is logged as `<logPrefix>.signal_failed` and the cancel is still sent.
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
    if (signal !== undefined) await sendSignal(deps, handle, workflowId, logPrefix, signal);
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
