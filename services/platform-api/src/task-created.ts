import type pg from 'pg';

const MAX_TASKS = 500;

const TASK_CREATED_SQL = `SELECT c.id, c.task_id, c.thread_id FROM unnest($1::text[]) AS t(task_id)
  CROSS JOIN LATERAL (SELECT e.id, e.task_id, e.payload->>'threadId' AS thread_id
      FROM event_log.event e
     WHERE e.type = 'task.created' AND e.task_id = t.task_id
     ORDER BY e.user_id, e.task_id, e.id LIMIT 1) c`;

export interface TaskCreated {
  id: string;
  task_id: string;
  thread_id: string | null;
}

export async function taskCreatedOf(c: pg.PoolClient, taskIds: string[]): Promise<TaskCreated[]> {
  const ids = [...new Set(taskIds)].slice(0, MAX_TASKS);
  if (ids.length === 0) return [];
  return (await c.query<TaskCreated>(TASK_CREATED_SQL, [ids])).rows;
}
