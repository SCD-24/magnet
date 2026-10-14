import { withUserContext } from '@magnet/db';
import type pg from 'pg';

const EVENT_COLUMNS = 'id, agent_id, task_id, type, payload, occurred_at, source, trust';

/** One event_log.event row as exposed to clients. */
export interface EventRow {
  id: string;
  agent_id: string | null;
  task_id: string | null;
  type: string;
  payload: unknown;
  occurred_at: Date;
  source: string;
  trust: string;
}

/**
 * Fetch one event by id under the user's RLS context.
 * @param pool - connection pool.
 * @param userId - tenant ULID.
 * @param id - event ULID.
 * @returns the row, or undefined when invisible/absent.
 */
export async function fetchEvent(
  pool: pg.Pool,
  userId: string,
  id: string,
): Promise<EventRow | undefined> {
  const sql = `SELECT ${EVENT_COLUMNS} FROM event_log.event WHERE id = $1`;
  const res = await withUserContext(pool, userId, (c) => c.query<EventRow>(sql, [id]));
  return res.rows[0];
}

/**
 * List a thread's message and task events in id order, under the user's RLS context.
 * @param pool - connection pool.
 * @param userId - tenant ULID.
 * @param threadId - thread ULID.
 * @param after - exclusive id cursor, or null.
 * @param limit - page size.
 */
export async function listThreadEvents(
  pool: pg.Pool,
  userId: string,
  threadId: string,
  after: string | null,
  limit: number,
): Promise<EventRow[]> {
  const sql = `SELECT ${EVENT_COLUMNS} FROM event_log.event
    WHERE payload->>'threadId' = $1
      AND (type IN ('message.received','agent.reply') OR type LIKE 'task.%')
      AND ($2::text IS NULL OR id > $2)
    ORDER BY id LIMIT $3`;
  const res = await withUserContext(pool, userId, (c) =>
    c.query<EventRow>(sql, [threadId, after, limit]),
  );
  return res.rows;
}
