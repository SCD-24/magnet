/**
 * runtime.task.run_id: a run is everything that follows one user message or one routine firing.
 * A root task starts the run under an id derived from its trigger; a task woken, delegated or
 * resumed by another task continues that task's run. A parent without a run (created before the
 * column existed) gives the child none: NULL means no run. Never reuses correlation_id, which
 * drives the hop budget, the wake cap and the dropped-message groups.
 */
import type pg from 'pg';

/** Where a new task's run comes from. */
export type RunOrigin =
  /** A root task: `root` is the run id (the user message's event id). */
  | { root: string }
  /** A continuation: the run of this task (the sender or delegating task). */
  | { parentTaskId: string };

const SELECT_RUN = 'SELECT run_id FROM runtime.task WHERE id = $1';

/**
 * The run id a new task is stored with.
 * @param c - a client inside the caller's user-scoped transaction.
 * @param origin - where the run comes from.
 * @returns the root's run id, or the parent task's run id; null when the parent has none or is
 *   not visible.
 */
export async function runIdOf(c: pg.PoolClient, origin: RunOrigin): Promise<string | null> {
  if ('root' in origin) return origin.root;
  const res = await c.query<{ run_id: string | null }>(SELECT_RUN, [origin.parentTaskId]);
  return res.rows[0]?.run_id ?? null;
}
