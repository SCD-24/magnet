import { CancellationScope, condition, isCancellation, log, patched } from '@temporalio/workflow';
import type { ChildWorkflowHandle, Workflow } from '@temporalio/workflow';
import { DELEGATION_WRAP_UP_GRACE_MINUTES } from '@magnet/runtime-contracts';
import type { DelegationOutcome, TaskWorkflowInput } from '@magnet/runtime-contracts';
import type { DelegationActivities, Prepared } from './delegation-wait.js';

export const DELEGATION_WRAP_UP_PATCH = 'delegation-wrap-up-v1';
const MS_PER_MINUTE = 60_000;

export interface ChildRun {
  prepared: Prepared;
  scope: CancellationScope;
  shielded?: boolean;
  started?: Promise<ChildWorkflowHandle<Workflow>>;
  done: Promise<void>;
  outcome?: DelegationOutcome;
  timedOut?: boolean;
}

async function askToWrapUp(
  input: TaskWorkflowInput,
  runs: ChildRun[],
  acts: DelegationActivities,
): Promise<void> {
  const open = runs.filter((r) => r.outcome === undefined);
  await Promise.all(
    open.map(async (run) => {
      const childTaskId = run.prepared.res.childTaskId;
      try {
        await acts.requestWrapUp({ userId: input.userId, parentTaskId: input.taskId, childTaskId });
      } catch (error) {
        if (isCancellation(error)) return;
        log.warn('wrap-up request for a delegated child failed', { childTaskId });
      }
    }),
  );
}

async function graceWithRequests(
  input: TaskWorkflowInput,
  runs: ChildRun[],
  graceMs: number,
  acts: DelegationActivities,
): Promise<boolean> {
  const askScope = new CancellationScope({ cancellable: true });
  const asking = askScope.run(() => askToWrapUp(input, runs, acts));
  try {
    return await condition(() => runs.every((r) => r.outcome !== undefined), graceMs);
  } finally {
    askScope.cancel();
    await asking;
  }
}

export async function awaitRuns(
  input: TaskWorkflowInput,
  runs: ChildRun[],
  waitMs: number,
  acts: DelegationActivities,
): Promise<DelegationOutcome[]> {
  const allDone = (): boolean => runs.every((r) => r.outcome !== undefined);
  const graceMs = DELEGATION_WRAP_UP_GRACE_MINUTES * MS_PER_MINUTE;
  let finished: boolean;
  if (patched(DELEGATION_WRAP_UP_PATCH) && waitMs > graceMs) {
    finished = await condition(allDone, waitMs - graceMs);
    if (!finished) finished = await graceWithRequests(input, runs, graceMs, acts);
  } else finished = await condition(allDone, waitMs);
  const late = finished ? [] : runs.filter((r) => r.outcome === undefined);
  for (const run of late) {
    run.timedOut = true;
    run.scope.cancel();
  }
  await Promise.all(late.map((r) => r.done));
  return runs.map((r) => (late.includes(r) ? 'timed_out' : (r.outcome ?? 'failed')));
}
