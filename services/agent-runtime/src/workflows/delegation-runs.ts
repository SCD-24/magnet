import { CancellationScope, condition, isCancellation, log, patched } from '@temporalio/workflow';
import type { ChildWorkflowHandle, Workflow } from '@temporalio/workflow';
import { DELEGATION_WRAP_UP_GRACE_MINUTES } from '@magnet/runtime-contracts';
import type { DelegationOutcome, TaskWorkflowInput } from '@magnet/runtime-contracts';
import type { DelegationActivities, Prepared } from './delegation-wait.js';

/** Marker of the two-phase wait (#884 B2b): workflows that started their wait before it keep one phase. */
export const DELEGATION_WRAP_UP_PATCH = 'delegation-wrap-up-v1';
const MS_PER_MINUTE = 60_000;

/** One child running in its own cancellable scope. */
export interface ChildRun {
  prepared: Prepared;
  scope: CancellationScope;
  /** The scope is shielded from the parent's cancellation (childScope). */
  shielded?: boolean;
  /** The child's start, once asked for. */
  started?: Promise<ChildWorkflowHandle<Workflow>>;
  done: Promise<void>;
  outcome?: DelegationOutcome;
  /** Set when the run was still going at the wait limit and was cancelled for it. */
  timedOut?: boolean;
}

/**
 * Ask every child still running to wrap up. Best effort: the ids come from the prepare results
 * (the workflow's own delegation records) and the task is the workflow's own, never a tool
 * argument. A failed request only means that child gets no early notice; it is still cancelled at
 * the limit. Runs inside its own cancellable scope: awaitRuns cancels it when the grace ends, so a
 * slow request cannot hold the wait past the limit; the cancellation is not an error here (a
 * cancellation of the parent itself surfaces from the wait that follows).
 */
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

/**
 * The second phase: wait out the grace while the wrap-up requests are in flight in their own
 * scope. The grace timer does not wait for the requests, and the scope is cancelled when the grace
 * ends, so a slow or down database cannot push the total wait past the limit.
 */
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

/**
 * Wait for every child or the delegation wait limit; children still running then are cancelled
 * (and awaited) and count as timed out. The wait has two phases (#884 B2b): at the limit minus
 * the wrap-up grace, each child still running is asked to wrap up (requestWrapUp) while the rest
 * of the grace period is waited. The total stays the limit.
 */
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
