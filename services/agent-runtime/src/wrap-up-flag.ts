import { withUserContext } from '@magnet/db';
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
 * The platform's own line before the last reply of a delegate that was asked to wrap up and was
 * cancelled before it finished. It claims no more than that: the reply may be a handover or an
 * ordinary answer. Fixed text plus the handle, kept to plain characters; no child text.
 * @param handle - the delegate's handle.
 */
export function cancelledAfterWrapUpLine(handle: string): string {
  return (
    `Platform note: @${plainName(handle)} was asked to wrap up and was cancelled before it ` +
    'finished; its last reply follows.'
  );
}
