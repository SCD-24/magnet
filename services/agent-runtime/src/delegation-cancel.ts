import { withUserContext } from '@magnet/db';
import { EVENT_TYPES, TASK_CANCEL_REASONS } from '@magnet/runtime-contracts';
import type { CollectDelegationResultResult, TaskCancelReason } from '@magnet/runtime-contracts';
import type pg from 'pg';

const SELECT_CANCEL_REASON = `SELECT payload->>'reason' AS reason FROM event_log.event
  WHERE task_id = $1 AND user_id = $2 AND type = '${EVENT_TYPES.taskCancelled}' AND trust = 'system'
  ORDER BY id DESC LIMIT 1`;

const CANCEL_REASONS: ReadonlySet<unknown> = new Set<TaskCancelReason>(TASK_CANCEL_REASONS);

export async function cancelReasonOf(
  pool: pg.Pool,
  userId: string,
  childTaskId: string,
): Promise<TaskCancelReason | undefined> {
  try {
    const reason = await withUserContext(pool, userId, async (c) => {
      const res = await c.query<{ reason: unknown }>(SELECT_CANCEL_REASON, [childTaskId, userId]);
      return res.rows[0]?.reason;
    });
    return CANCEL_REASONS.has(reason) ? (reason as TaskCancelReason) : undefined;
  } catch {
    return undefined;
  }
}

export function cancelledResult(
  handle: string,
  reason: TaskCancelReason,
): CollectDelegationResultResult {
  return {
    content: `@${handle}'s task was cancelled (${reason}) before it answered.`,
    isError: true,
  };
}
