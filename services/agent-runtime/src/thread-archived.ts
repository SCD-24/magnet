import { withUserContext } from '@magnet/db';
import type pg from 'pg';

// runtime_service reads whole thread_state rows (0273). RLS (app.user_id) scopes the read to the
// owner, so another tenant's thread reads as "no row", which is "not archived" (as in event-ingestion).
const SELECT_ARCHIVED = `SELECT archived_at FROM runtime.thread_state
  WHERE thread_id = $1 AND user_id = $2`;

/**
 * Whether a 1:1 thread is archived (/archive, or /rewind which archives the old thread). A thread
 * with no state row is not archived. Paths that start work on their own, with no user message
 * (wake_when wakes, keep-awake check-ins, agent-reply returns), call this so an archived chat gets
 * no new task and no new reply, as routine deliveries are kept out of it (#1213).
 * @param pool - the runtime pool.
 * @param userId - the thread's owner.
 * @param threadId - the thread to check.
 * @returns true when the thread's state row has archived_at set.
 */
export async function isThreadArchived(
  pool: pg.Pool,
  userId: string,
  threadId: string,
): Promise<boolean> {
  const found = await withUserContext(pool, userId, (c) =>
    c.query<{ archived_at: Date | string | null }>(SELECT_ARCHIVED, [threadId, userId]),
  );
  const archivedAt = found.rows[0]?.archived_at;
  return archivedAt !== null && archivedAt !== undefined;
}
