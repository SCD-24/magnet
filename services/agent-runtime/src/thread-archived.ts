import { withUserContext } from '@magnet/db';
import type pg from 'pg';

const SELECT_ARCHIVED = `SELECT archived_at FROM runtime.thread_state
  WHERE thread_id = $1 AND user_id = $2`;
const SELECT_ROOM_ARCHIVED = `SELECT archived_at FROM runtime.room
  WHERE id = $1 AND user_id = $2`;

type ArchivedRow = { archived_at: Date | string | null };

function isSet(rows: ArchivedRow[]): boolean {
  const archivedAt = rows[0]?.archived_at;
  return archivedAt !== null && archivedAt !== undefined;
}

export async function isThreadArchived(
  pool: pg.Pool,
  userId: string,
  threadId: string,
): Promise<boolean> {
  return withUserContext(pool, userId, (c) => archivedOn(c, userId, threadId));
}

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
