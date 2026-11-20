/**
 * Backfill: queues the source rows a user had before they were indexed, in steps.
 *
 * memory.index_state.backfill holds, per source, the last id queued or 'done'. A step runs in the
 * ENQUEUE transaction of index-run.ts and takes only memory.index_queue rows; an insert that
 * meets the uncommitted queue row of a source write waits for it, bounded by lock_timeout.
 */
import { SOURCE_ROWS } from './sources.js';
import type { Db } from './sources.js';

/** Source rows one step queues per source. */
export const BACKFILL_STEP_ROWS = 500;
/** The backfill entry of a source whose every row has been queued. */
export const BACKFILL_DONE = 'done';

const STATE_SQL = 'SELECT backfill FROM memory.index_state WHERE user_id = $1';
const SAVE_SQL = `UPDATE memory.index_state SET backfill = backfill || $2::jsonb
  WHERE user_id = $1`;

/** Queues the next rows of one source after `$3`, in primary-key order; reports how many and the last. */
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

/** Number of source rows a backfill step looked at, per source. */
export type BackfillCounts = Record<string, number>;

/**
 * Queues, for each source whose backfill entry is not 'done', the next BACKFILL_STEP_ROWS source
 * ids after the stored last id and stores the new last id, or 'done' once a step comes back
 * short. A source already in the queue keeps its row (ON CONFLICT DO NOTHING). A user without a
 * memory.index_state row is not indexed and nothing is queued.
 * @param c - a client inside the user's transaction (app.user_id set, advisory lock held).
 * @param userId - the user of that transaction.
 * @param rows - the sources to backfill (default: SOURCE_ROWS).
 * @returns the source rows looked at per source; empty when nothing was left to do.
 */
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
