import { lockTaskEnd, withUserContext } from '@magnet/db';
import { CancelledFailure, Context } from '@temporalio/activity';
import type pg from 'pg';
import { inActivity } from './checkpoint.js';

/** Reason of the cancellation thrown when no activity cancellation error is at hand. */
const CANCELLED_REASON = 'CANCELLED';

/** Message of a cancelled step; the activity's own cancel reason is named after it. */
const cancelledMessage = (reason: string) => `step cancelled (reason: ${reason})`;

/** The task's status ($1: task id), read under the task's end lock. */
const TASK_STATUS = 'SELECT status FROM runtime.task WHERE id = $1';

/** Where a running step learns that its workflow asked it to stop. */
export interface CancelSource {
  /** Aborts when the activity is cancelled; handed to the model call so a long call ends early. */
  signal: AbortSignal;
  /** Whether the workflow asked the step to stop (not a timeout or a worker shutdown). */
  requested(): boolean;
  /**
   * Whether Temporal gave up on this attempt (it timed out, or the server no longer knows it)
   * without the workflow asking it to stop; absent = never. Temporal retries such an attempt.
   */
  abandoned?(): boolean;
}

/**
 * Thrown at a safe point of an attempt Temporal abandoned. Unlike the user-Stop cancellation it
 * writes nothing on the way out and keeps the checkpoint: the retried attempt resumes from it.
 */
export class StepAbandoned extends Error {
  constructor() {
    super('step attempt abandoned (timed out or no longer known to the server)');
    this.name = 'StepAbandoned';
  }
}

/**
 * The running Temporal activity's cancellation; undefined outside an activity. Only a cancel the
 * workflow requested counts as `requested`: a timeout or a worker shutdown is retried from the
 * checkpoint instead. A timeout reaches the signal without a heartbeat (the worker's own timers
 * for the heartbeat and start-to-close timeouts cancel it); a heartbeat the server answers with
 * not-found does too.
 * @returns the activity's cancel source, or undefined.
 */
export function activityCancelSource(): CancelSource | undefined {
  if (!inActivity()) return undefined;
  const context = Context.current();
  const signal = context.cancellationSignal;
  return {
    signal,
    requested: () => signal.aborted && context.cancellationDetails?.cancelRequested === true,
    abandoned: () => {
      const details = signal.aborted ? context.cancellationDetails : undefined;
      if (details === undefined || details.cancelRequested) return false;
      return details.timedOut || details.notFound;
    },
  };
}

/**
 * The step's cancel source: the injected one, else the running activity's.
 * @param deps - holds the injected source factory, if any.
 * @returns the cancel source, or undefined when nothing can cancel the step.
 */
export function cancelSourceOf(deps: {
  cancelSource?: () => CancelSource | undefined;
}): CancelSource | undefined {
  return (deps.cancelSource ?? activityCancelSource)();
}

/**
 * A safe point: throw the cancellation when the workflow asked the step to stop, so Temporal
 * records the activity as cancelled. The activity's own cancellation error is rethrown when known,
 * with a message that says the step was cancelled and keeps its reason (e.g. NOT_FOUND) as detail.
 * An attempt Temporal abandoned (see `stopIfAbandoned`) stops here too, without the cancellation.
 * @param source - the step's cancel source; undefined never cancels.
 */
export function stopIfCancelled(source: CancelSource | undefined): void {
  stopIfAbandoned(source);
  if (source?.requested() !== true) return;
  const reason: unknown = source.signal.reason;
  if (!(reason instanceof CancelledFailure)) throw new CancelledFailure(CANCELLED_REASON);
  throw new CancelledFailure(cancelledMessage(reason.message), [reason.message], reason);
}

/**
 * A safe point of an attempt Temporal abandoned: throw StepAbandoned, so the attempt stops before
 * it writes anything more. A workflow-requested cancel is never an abandonment.
 * @param source - the step's cancel source; undefined never stops.
 */
export function stopIfAbandoned(source: CancelSource | undefined): void {
  if (source === undefined || source.requested()) return;
  if (source.abandoned?.() === true) throw new StepAbandoned();
}

/**
 * Run a model call between two safe points, handing it the abort signal. A call that fails
 * because the step was cancelled (aborted mid-stream) ends as the cancellation, not a gateway error.
 * @param source - the step's cancel source.
 * @param call - the model call, given the signal to abort on.
 * @returns the call's result.
 */
export async function cancellableCall<T>(
  source: CancelSource | undefined,
  call: (signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  stopIfCancelled(source);
  try {
    return await call(source?.signal);
  } catch (error) {
    stopIfCancelled(source);
    throw error;
  }
}

/**
 * Run `work`; when it ends in the cancellation, run `cleanup` first (end or record what the cancel
 * left behind), then throw on. Any other failure passes through untouched.
 * @param work - the step work that may stop at a safe point.
 * @param cleanup - runs only when `work` threw the cancellation; may throw it itself.
 * @returns what `work` returned.
 */
export async function onCancelled<T>(
  work: () => Promise<T>,
  cleanup: () => Promise<void>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof CancelledFailure) await cleanup();
    throw error;
  }
}

/**
 * The other safe point of a final write, in its transaction: take the task's end lock (agent-runtime
 * takes it to record a user cancel), then throw the cancellation when the task was already
 * recorded as cancelled. The cancel reaches the activity's signal only through a heartbeat, seconds
 * late; the database tells at once. A task row this role cannot see is not cancelled.
 * @param client - the final write's client, inside its transaction.
 * @param taskId - the step's task.
 */
async function stopIfTaskCancelled(client: pg.PoolClient, taskId: string): Promise<void> {
  await lockTaskEnd(client, taskId);
  const task = await client.query<{ status: string | null }>(TASK_STATUS, [taskId]);
  if (task.rows[0]?.status === 'cancelled') throw new CancelledFailure(CANCELLED_REASON);
}

/**
 * A writer of the step's final result: each write runs in one user transaction that opens at a
 * safe point and holds the task's end lock, so a step cancelled before it (by its workflow, or a
 * cancel already recorded on the task) writes nothing (the transaction rolls back), and a cancel
 * recorded later sees the committed reply and leaves the task alone. `dropped` then runs (record
 * the spend, drop the checkpoint) before the cancellation is thrown on.
 * @param deps - holds the pool and the cancel source.
 * @param step - the user whose context the write runs in, and the step's task.
 * @param dropped - runs when the write was stopped by the cancellation.
 * @returns the writer, given the transaction body.
 */
export function finalWriter(
  deps: { pool: pg.Pool; cancelSource?: () => CancelSource | undefined },
  step: { userId: string; taskId: string },
  dropped: () => Promise<void>,
) {
  const cancel = cancelSourceOf(deps);
  return <T>(write: (client: pg.PoolClient) => Promise<T>): Promise<T> => {
    const body = async (client: pg.PoolClient) => {
      stopIfCancelled(cancel);
      await stopIfTaskCancelled(client, step.taskId);
      return write(client);
    };
    return onCancelled(() => withUserContext(deps.pool, step.userId, body), dropped);
  };
}
