import type pg from 'pg';

const LOCK_TASK_END = "SELECT pg_advisory_xact_lock(hashtextextended('task-end:' || $1, 0))";

export async function lockTaskEnd(client: pg.PoolClient, taskId: string): Promise<void> {
  await client.query(LOCK_TASK_END, [taskId]);
}
