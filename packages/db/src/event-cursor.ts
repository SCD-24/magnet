import type pg from 'pg';
import { decodeTime, encodeTime } from 'ulid';

/**
 * ULIDs are not commit-ordered: an event with a lower id can commit after the cursor
 * passed it. Each drain re-reads from this far before the cursor's timestamp; routing
 * is idempotent (unique task per source event, REJECT_DUPLICATE workflow ids).
 */
export const CURSOR_LOOKBACK_MS = 10_000;

const ULID_TIME_LEN = 10;
const ULID_RANDOM_LEN = 16;

// GREATEST: the cursor never moves backwards, even with several replicas or lookback reprocessing.
const SAVE_CURSOR = `INSERT INTO runtime.subscription_cursor (name, last_event_id, updated_at)
  VALUES ($1, $2, now())
  ON CONFLICT (name) DO UPDATE SET
    last_event_id = GREATEST(runtime.subscription_cursor.last_event_id, EXCLUDED.last_event_id),
    updated_at = now()`;

/**
 * Smallest ULID lookback before the cursor's timestamp.
 * @param cursor - last handled event id, or null.
 * @returns the exclusive lower bound for the next read, or null to read from the start.
 */
export function lookbackFloor(cursor: string | null): string | null {
  if (cursor === null) return null;
  const ms = Math.max(decodeTime(cursor) - CURSOR_LOOKBACK_MS, 0);
  return encodeTime(ms, ULID_TIME_LEN) + '0'.repeat(ULID_RANDOM_LEN);
}

/**
 * Read a subscription cursor.
 * @param pool - database pool.
 * @param name - cursor name.
 * @returns the last handled event id, or null when none is stored.
 */
export async function readCursor(pool: pg.Pool, name: string): Promise<string | null> {
  const res = await pool.query<{ last_event_id: string | null }>(
    'SELECT last_event_id FROM runtime.subscription_cursor WHERE name = $1',
    [name],
  );
  return res.rows[0]?.last_event_id ?? null;
}

/**
 * Advance a subscription cursor (never moves backwards).
 * @param pool - database pool.
 * @param name - cursor name.
 * @param lastEventId - last handled event id.
 */
export async function saveCursor(pool: pg.Pool, name: string, lastEventId: string): Promise<void> {
  await pool.query(SAVE_CURSOR, [name, lastEventId]);
}
