/*
 * A coordinator told why it is cancelled tells each delegate before it cancels it, so the delegate
 * records its task as cancelled; one cancelled without a reason only cancels them. Sub-agents are
 * not signalled: endSubAgents closes their rows. Part of the workflow bundle: no node imports.
 */
import { CancellationScope, log, patched } from '@temporalio/workflow';
import type { ChildRun } from './delegation-runs.js';
import type { DelegationDeps } from './delegation-wait.js';
import { TASK_CANCEL_SIGNAL } from './task-cancel.js';
import type { TaskCancelSignal } from './task-cancel.js';

/** Gate: delegates started before it are cancelled by scope propagation, without a reason. */
export const DELEGATION_PARENT_CANCEL_PATCH = 'delegation-parent-cancel-v1';

const PARENT_CANCELLED: TaskCancelSignal = { reason: 'parent_cancelled' };

/**
 * The scope one child runs in. A delegate's is shielded from the coordinator's cancellation, which
 * would reach the child before the reason: only cancelDelegates or the wait limit cancels it.
 */
export function childScope(kind: 'delegate' | 'spawn'): {
  scope: CancellationScope;
  shielded: boolean;
} {
  if (kind !== 'delegate' || !patched(DELEGATION_PARENT_CANCEL_PATCH)) {
    return { scope: new CancellationScope({ cancellable: true }), shielded: false };
  }
  const shield = new CancellationScope({ cancellable: false });
  return { scope: new CancellationScope({ cancellable: true, parent: shield }), shielded: true };
}

/** Signal the reason, wait until it is delivered, then cancel. A failed signal still cancels. */
async function signalThenCancel(run: ChildRun): Promise<void> {
  try {
    const child = await run.started;
    await child?.signal(TASK_CANCEL_SIGNAL, PARENT_CANCELLED);
  } catch (error) {
    const childTaskId = run.prepared.res.childTaskId;
    log.warn('cancel reason for a delegated child was not delivered', {
      childTaskId,
      err: String(error),
    });
  }
  run.scope.cancel();
}

/**
 * The coordinator was cancelled: cancel every delegate still running. Their scopes are shielded,
 * so nothing else would. Only a coordinator that was itself told why sends them a reason first; a
 * wait limit, a failed parent or a termination above it leaves them without one.
 * @param runs - the fan-in's children.
 * @param coordinator - says whether it received a cancel reason.
 */
export async function cancelDelegates(
  runs: ChildRun[],
  coordinator: Pick<DelegationDeps, 'toldCancel'>,
): Promise<void> {
  const open = runs.filter((r) => r.shielded && r.outcome === undefined && r.timedOut !== true);
  if (!coordinator.toldCancel()) {
    for (const run of open) run.scope.cancel();
    return;
  }
  await CancellationScope.nonCancellable(() => Promise.all(open.map(signalThenCancel)));
}

/**
 * Both results of the fan-in and what runs beside it. A cancelled coordinator also waits for the
 * fan-in to have cancelled its delegates, however early the other side threw.
 */
export async function fanBeside<A, B>(fanning: Promise<A>, beside: Promise<B>): Promise<[A, B]> {
  try {
    return await Promise.all([fanning, beside]);
  } catch (error) {
    if (CancellationScope.current().consideredCancelled) await Promise.allSettled([fanning]);
    throw error;
  }
}
