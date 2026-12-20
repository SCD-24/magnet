import { lockTaskEnd, withUserContext } from '@magnet/db';
import { CancelledFailure, Context } from '@temporalio/activity';
import type pg from 'pg';
import { inActivity } from './checkpoint.js';

const CANCELLED_REASON = 'CANCELLED';

const cancelledMessage = (reason: string) => `step cancelled (reason: ${reason})`;

const TASK_STATUS = 'SELECT status FROM runtime.task WHERE id = $1';

export interface CancelSource {
  signal: AbortSignal;
  requested(): boolean;
  abandoned?(): boolean;
}

export class StepAbandoned extends Error {
  constructor() {
    super('step attempt abandoned (timed out or no longer known to the server)');
    this.name = 'StepAbandoned';
  }
}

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

export function cancelSourceOf(deps: {
  cancelSource?: () => CancelSource | undefined;
}): CancelSource | undefined {
  return (deps.cancelSource ?? activityCancelSource)();
}

export function stopIfCancelled(source: CancelSource | undefined): void {
  stopIfAbandoned(source);
  if (source?.requested() !== true) return;
  const reason: unknown = source.signal.reason;
  if (!(reason instanceof CancelledFailure)) throw new CancelledFailure(CANCELLED_REASON);
  throw new CancelledFailure(cancelledMessage(reason.message), [reason.message], reason);
}

export function stopIfAbandoned(source: CancelSource | undefined): void {
  if (source === undefined || source.requested()) return;
  if (source.abandoned?.() === true) throw new StepAbandoned();
}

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

async function stopIfTaskCancelled(client: pg.PoolClient, taskId: string): Promise<void> {
  await lockTaskEnd(client, taskId);
  const task = await client.query<{ status: string | null }>(TASK_STATUS, [taskId]);
  if (task.rows[0]?.status === 'cancelled') throw new CancelledFailure(CANCELLED_REASON);
}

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
