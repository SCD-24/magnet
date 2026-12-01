import { withUserContext } from '@magnet/db';
import type pg from 'pg';

// runtime_service reads whole thread_state rows (0273). RLS (app.user_id) scopes the read to the
// owner, so another tenant's thread reads as "no row", which is "not archived" (as in event-ingestion).
const SELECT_ARCHIVED = `SELECT archived_at FROM runtime.thread_state
  WHERE thread_id = $1 AND user_id = $2`;
// A room's thread id is the room id, and archiving a room sets only runtime.room.archived_at (it
// writes no thread_state row). runtime_service may read runtime.room (0030), also under RLS.
const SELECT_ROOM_ARCHIVED = `SELECT archived_at FROM runtime.room
  WHERE id = $1 AND user_id = $2`;

type ArchivedRow = { archived_at: Date | string | null };

function isSet(rows: ArchivedRow[]): boolean {
  const archivedAt = rows[0]?.archived_at;
  return archivedAt !== null && archivedAt !== undefined;
}

/**
 * Whether a thread is archived: a 1:1 thread (/archive, or /rewind which archives the old thread)
 * or a room (its own archived_at). A thread with no state row and no room is not archived. Paths
 * that start work on their own, with no user message (wake_when wakes, keep-awake check-ins, agent-reply returns), call this so an archived chat gets
 * no new task and no new reply, as routine deliveries are kept out of it (#1213).
 * @param pool - the runtime pool.
 * @param userId - the thread's owner.
 * @param threadId - the thread to check.
 * @returns true when the thread's state row, or the room with that id, has archived_at set.
 */
export async function isThreadArchived(
  pool: pg.Pool,
  userId: string,
  threadId: string,
): Promise<boolean> {
  return withUserContext(pool, userId, (c) => archivedOn(c, userId, threadId));
}

/**
 * {@link isThreadArchived} on the caller's own user-scoped transaction, so a task insert can check
 * it in the transaction that inserts (#1214 R2).
 * @param c - a client inside a user-scoped transaction (withUserContext) of `userId`.
 * @param userId - the thread's owner.
 * @param threadId - the thread to check.
 * @returns true when the thread's state row, or the room with that id, has archived_at set.
 */
export async function archivedOn(
  c: pg.PoolClient,
  userId: string,
  threadId: string,
): Promise<boolean> {
  const state = await c.query<ArchivedRow>(SELECT_ARCHIVED, [threadId, userId]);
  if (isSet(state.rows)) return true;
  const room = await c.query<ArchivedRow>(SELECT_ROOM_ARCHIVED, [threadId, userId]);
  return isSet(room.rows);
}
