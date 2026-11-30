import { withUserContext } from '@magnet/db';
import type { RuntimeActivityDeps } from './activities.js';

const SELECT_GOAL = 'SELECT goal FROM runtime.thread_state WHERE thread_id = $1';

/**
 * The `threadGoal` context field: the user's standing goal of the thread, read under the user's
 * row-level security; nothing when the thread has no state row or no goal.
 * @param deps - the pool.
 * @param userId - tenant id.
 * @param threadId - the task's thread.
 */
export async function threadGoalField(
  deps: Pick<RuntimeActivityDeps, 'pool'>,
  userId: string,
  threadId: string,
): Promise<{ threadGoal?: string }> {
  const res = await withUserContext(deps.pool, userId, (c) =>
    c.query<{ goal: string | null }>(SELECT_GOAL, [threadId]),
  );
  const goal = res.rows[0]?.goal ?? '';
  return goal === '' ? {} : { threadGoal: goal };
}
