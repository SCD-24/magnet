import { CancellationScope, log, patched } from '@temporalio/workflow';
import type { ChildRun } from './delegation-runs.js';
import type { DelegationDeps } from './delegation-wait.js';
import { TASK_CANCEL_SIGNAL } from './task-cancel.js';
import type { TaskCancelSignal } from './task-cancel.js';

export const DELEGATION_PARENT_CANCEL_PATCH = 'delegation-parent-cancel-v1';

const PARENT_CANCELLED: TaskCancelSignal = { reason: 'parent_cancelled' };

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

export async function fanBeside<A, B>(fanning: Promise<A>, beside: Promise<B>): Promise<[A, B]> {
  try {
    return await Promise.all([fanning, beside]);
  } catch (error) {
    if (CancellationScope.current().consideredCancelled) await Promise.allSettled([fanning]);
    throw error;
  }
}
