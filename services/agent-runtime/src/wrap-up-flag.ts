import { withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { plainName } from './delegation-progress.js';

// Whether the coordinator's wait asked this child to wrap up (0301); the task id scopes the read.
const SELECT_WRAPPED_UP = `SELECT wrap_up_requested_at IS NOT NULL AS asked
  FROM runtime.task WHERE id = $1`;

/**
 * True when the child task was asked to wrap up. A failed or empty read is "not asked": the
 * result is then worded as before, never failed.
 * @param pool - the pool (runtime_service reads the column under the user's context).
 * @param userId - the owner of the task.
 * @param childTaskId - the child's task.
 */
export async function wasAskedToWrapUp(
  pool: pg.Pool,
  userId: string,
  childTaskId: string,
): Promise<boolean> {
  try {
    return await withUserContext(pool, userId, async (c) => {
      const res = await c.query<{ asked: boolean }>(SELECT_WRAPPED_UP, [childTaskId]);
      return res.rows[0]?.asked === true;
    });
  } catch {
    return false;
  }
}

/**
 * The platform's own line before a result from a child that was asked to wrap up; fixed text plus
 * the child's name, kept to plain characters. A delegate is named `@handle`, a sub-agent by its name.
 * @param name - the delegate's handle or the sub-agent's name.
 * @param kind - `delegate` (default) or `sub-agent`.
 */
export function wrappedUpLine(name: string, kind: 'delegate' | 'sub-agent' = 'delegate'): string {
  const who = kind === 'delegate' ? `@${plainName(name)}` : `sub-agent ${plainName(name)}`;
  return (
    `Platform note: ${who} was asked to wrap up because the wait limit was near, ` +
    'so what follows is a handover, not a finished task. Check what is done before you rely on it.'
  );
}

/**
 * The child's last reply when it was written at or after the wrap-up request, so an ordinary reply
 * from before the request is never passed off as the answer to it. Same filters as the completed
 * path's read. One statement, so occurred_at (the worker's now()) and wrap_up_requested_at (now() of
 * requestWrapUp) are compared by the database, never by this process's clock. Read-only.
 */
export const SELECT_REPLY_AFTER_WRAP_UP = `SELECT e.payload FROM event_log.event e
  JOIN runtime.task t ON t.id = e.task_id AND e.user_id = t.user_id
  WHERE e.task_id = $1 AND e.type = '${EVENT_TYPES.agentReply}' AND e.trust = 'untrusted'
    AND e.payload->>'via' IS NULL
    AND t.wrap_up_requested_at IS NOT NULL AND e.occurred_at >= t.wrap_up_requested_at
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1`;

/**
 * The platform's own line before the last reply of a child that was asked to wrap up and was
 * cancelled before it finished. It claims no more than that: the reply may be a handover or an
 * ordinary answer. Fixed text plus the name, kept to plain characters; no child text.
 * @param name - the delegate's handle or the sub-agent's name.
 * @param kind - `delegate` (default) or `sub-agent`.
 */
export function cancelledAfterWrapUpLine(
  name: string,
  kind: 'delegate' | 'sub-agent' = 'delegate',
): string {
  const who = kind === 'delegate' ? `@${plainName(name)}` : `sub-agent ${plainName(name)}`;
  return `Platform note: ${who} was asked to wrap up and was cancelled before it finished; its last reply follows.`;
}
