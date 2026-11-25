import type pg from 'pg';

/** Most task ids one read resolves. */
const MAX_TASKS = 500;

/**
 * Each task's task.created, by task id, read with plain row-level security (tenant_isolation
 * decides what is visible). task_id is a column, so its equality is leakproof and an index
 * condition of 0231's event_user_task_created_idx; each task is read in that index's order with
 * LIMIT 1, so one task is one index probe even when its model calls and tool events dominate the
 * statistics (packages/db thread-task-created.db.test.ts).
 */
const TASK_CREATED_SQL = `SELECT c.id, c.task_id, c.thread_id FROM unnest($1::text[]) AS t(task_id)
  CROSS JOIN LATERAL (SELECT e.id, e.task_id, e.payload->>'threadId' AS thread_id
      FROM event_log.event e
     WHERE e.type = 'task.created' AND e.task_id = t.task_id
     ORDER BY e.user_id, e.task_id, e.id LIMIT 1) c`;

/** A task's task.created event: its id and the thread it names. */
export interface TaskCreated {
  id: string;
  task_id: string;
  thread_id: string | null;
}

/**
 * The visible task.created events of the given tasks (at most the first 500 distinct ids).
 * @param c - a client under the user's RLS context.
 * @param taskIds - task ids, in any order, duplicates allowed.
 * @returns one entry per task that has a visible task.created.
 */
export async function taskCreatedOf(c: pg.PoolClient, taskIds: string[]): Promise<TaskCreated[]> {
  const ids = [...new Set(taskIds)].slice(0, MAX_TASKS);
  if (ids.length === 0) return [];
  return (await c.query<TaskCreated>(TASK_CREATED_SQL, [ids])).rows;
}
