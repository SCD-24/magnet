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

/** A cursor as one drain pass holds it: its name and the value it last read or saved. */
export interface HeldCursor {
  name: string;
  saved: string | null;
}

/**
 * Save a drain's cursor once per batch: at the batch's last handled event, and only when that
 * is past the held value (a pass that only re-read the lookback window writes nothing).
 * @param pool - database pool.
 * @param cursor - the held cursor; `saved` is updated after a save.
 * @param lastEventId - last handled event id of the batch, or undefined when none was handled.
 */
export async function advanceCursor(
  pool: pg.Pool,
  cursor: HeldCursor,
  lastEventId: string | undefined,
): Promise<void> {
  if (lastEventId === undefined) return;
  if (cursor.saved !== null && lastEventId <= cursor.saved) return;
  await saveCursor(pool, cursor.name, lastEventId);
  cursor.saved = lastEventId;
}
