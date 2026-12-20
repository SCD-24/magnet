import { SOURCE_ROWS } from './sources.js';
import type { Db } from './sources.js';

export const BACKFILL_STEP_ROWS = 500;
export const BACKFILL_DONE = 'done';

const STATE_SQL = 'SELECT backfill FROM memory.index_state WHERE user_id = $1';
const SAVE_SQL = `UPDATE memory.index_state SET backfill = backfill || $2::jsonb
  WHERE user_id = $1`;

function stepSql(source: string, id: string, from: string): string {
  return `WITH next AS (
      SELECT s.${id}::text AS source_id FROM ${from} AND s.${id}::text > $3
      ORDER BY s.${id}::text LIMIT $2
    ), queued AS (
      INSERT INTO memory.index_queue (user_id, source, source_id)
      SELECT $1::text, '${source}', next.source_id FROM next
      ON CONFLICT (user_id, source, source_id) DO NOTHING
    )
    SELECT count(*)::int AS rows, max(source_id) AS last FROM next`;
}

export type BackfillCounts = Record<string, number>;

export async function backfillStep(
  c: Db,
  userId: string,
  rows: typeof SOURCE_ROWS = SOURCE_ROWS,
): Promise<BackfillCounts> {
  const state = await c.query<{ backfill: Record<string, string> }>(STATE_SQL, [userId]);
  const backfill = state.rows[0]?.backfill;
  const counts: BackfillCounts = {};
  if (!backfill) return counts;
  const next: Record<string, string> = {};
  for (const [source, id, from] of rows) {
    const after = backfill[source] ?? '';
    if (after === BACKFILL_DONE) continue;
    const params = [userId, BACKFILL_STEP_ROWS, after];
    const res = await c.query<{ rows: number; last: string | null }>(
      stepSql(source, id, from),
      params,
    );
    const { rows: seen, last } = res.rows[0]!;
    counts[source] = seen;
    next[source] = seen < BACKFILL_STEP_ROWS || last === null ? BACKFILL_DONE : last;
  }
  if (Object.keys(next).length > 0) await c.query(SAVE_SQL, [userId, JSON.stringify(next)]);
  return counts;
}
