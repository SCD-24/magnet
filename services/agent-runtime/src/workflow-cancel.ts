import { WorkflowNotFoundError } from '@temporalio/client';
import type { RoutingDeps } from './routing.js';

export type CancelOutcome = 'requested' | 'gone' | 'failed' | 'unsupported';

export interface CancelSignal {
  name: string;
  arg: unknown;
}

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
    deps.logger.warn(
      { event: `${logPrefix}.cancel_failed`, workflowId, err: String(error) },
      'cancel',
    );
    return error instanceof WorkflowNotFoundError ? 'gone' : 'failed';
  }
}
