import { withUserContext } from '@magnet/db';
import { EVENT_TYPES, TASK_CANCEL_REASONS } from '@magnet/runtime-contracts';
import type { CollectDelegationResultResult, TaskCancelReason } from '@magnet/runtime-contracts';
import type pg from 'pg';

// The child's own task.cancelled record, when its cancel was recorded (a user cancel, or the
// parent's): only the reason enum is selected, scoped to the user like the failure code above.
const SELECT_CANCEL_REASON = `SELECT payload->>'reason' AS reason FROM event_log.event
  WHERE task_id = $1 AND user_id = $2 AND type = '${EVENT_TYPES.taskCancelled}' AND trust = 'system'
  ORDER BY id DESC LIMIT 1`;

// The only reasons the parent's text names; a Set, so no other string reaches the text.
const CANCEL_REASONS: ReadonlySet<unknown> = new Set<TaskCancelReason>(TASK_CANCEL_REASONS);

/**
 * Why the child's task was cancelled, from its task.cancelled event; undefined when none was
 * recorded, the reason is not a known one, or the read fails (the result is then as for a failure).
 * @param pool - the pool (read under the user's context).
 * @param userId - the owner of the task.
 * @param childTaskId - the child's task.
 */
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

/** The fixed error result for a child whose task was cancelled (not failed) before it answered. */
export function cancelledResult(
  handle: string,
  reason: TaskCancelReason,
): CollectDelegationResultResult {
  return {
    content: `@${handle}'s task was cancelled (${reason}) before it answered.`,
    isError: true,
  };
}
