import { withUserContext } from '@magnet/db';
import type { RuntimeActivityDeps } from './activities.js';

const SELECT_GOAL = 'SELECT goal FROM runtime.thread_state WHERE thread_id = $1';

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
