import type pg from 'pg';
import { decodeTime, encodeTime } from 'ulid';

export const CURSOR_LOOKBACK_MS = 10_000;

const ULID_TIME_LEN = 10;
const ULID_RANDOM_LEN = 16;

const SAVE_CURSOR = `INSERT INTO runtime.subscription_cursor (name, last_event_id, updated_at)
  VALUES ($1, $2, now())
  ON CONFLICT (name) DO UPDATE SET
    last_event_id = GREATEST(runtime.subscription_cursor.last_event_id, EXCLUDED.last_event_id),
    updated_at = now()`;

export function lookbackFloor(cursor: string | null): string | null {
  if (cursor === null) return null;
  const ms = Math.max(decodeTime(cursor) - CURSOR_LOOKBACK_MS, 0);
  return encodeTime(ms, ULID_TIME_LEN) + '0'.repeat(ULID_RANDOM_LEN);
}

export async function readCursor(pool: pg.Pool, name: string): Promise<string | null> {
  const res = await pool.query<{ last_event_id: string | null }>(
    'SELECT last_event_id FROM runtime.subscription_cursor WHERE name = $1',
    [name],
  );
  return res.rows[0]?.last_event_id ?? null;
}

export async function saveCursor(pool: pg.Pool, name: string, lastEventId: string): Promise<void> {
  await pool.query(SAVE_CURSOR, [name, lastEventId]);
}

export interface HeldCursor {
  name: string;
  saved: string | null;
}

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
