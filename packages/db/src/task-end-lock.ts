import type pg from 'pg';

/**
 * Transaction-scoped advisory lock on one task's end ($1: task id). The agent worker's final write
 * and agent-runtime's user cancel both take it first, so they never overlap: whichever commits
 * first is seen by the other (a READ COMMITTED statement after the lock sees the winner's rows).
 */
const LOCK_TASK_END = "SELECT pg_advisory_xact_lock(hashtextextended('task-end:' || $1, 0))";

/**
 * Take the task's end lock in the caller's transaction; it is held until that transaction ends.
 * Call it first in a transaction that writes a task's reply or records its cancel.
 * @param client - a client inside an open transaction.
 * @param taskId - the task whose end is being written.
 */
export async function lockTaskEnd(client: pg.PoolClient, taskId: string): Promise<void> {
  await client.query(LOCK_TASK_END, [taskId]);
}
