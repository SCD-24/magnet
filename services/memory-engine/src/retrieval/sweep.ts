/**
 * Sweep: reconciles a user's index with their sources, at most once an hour per user.
 *
 * It runs in the ENQUEUE transaction of index-run.ts, after the backfill step. It takes
 * memory.index_queue rows first and memory.index_chunk rows last, never a source row. The chunks
 * it deletes belong to sources that no longer exist, which no source write touches. So a source
 * write never deadlocks with the indexer; it may wait for at most one drain batch.
 *
 * It also queues, for re-indexing, the turns whose chunks were written before #169 and carry no
 * `web` label although the turn's taint_complete is not true (relabelUntrustedTurns).
 *
 * The orphan delete alone (sweepOrphans) also runs at the end of every indexer run for a user
 * whose state row is less than one hour old (index-run.ts).
 */
import { MAX_ATTEMPTS } from './index-write.js';
import { SOURCE_ROWS } from './sources.js';
import type { Db } from './sources.js';

/** Most source rows one sweep queues, and most orphan chunk rows it deletes. */
export const SWEEP_MAX_ROWS = 1_000;

/** What one sweep did; `ran` is false inside the hour after the last one. */
export interface SweepResult {
  ran: boolean;
  queued: number;
  /** Turns queued again because their chunks lacked the `web` label of an incomplete turn. */
  relabeled: number;
  retried: number;
  orphans: number;
}

const CLAIM_SQL = `UPDATE memory.index_state SET swept_at = now()
  WHERE user_id = $1 AND (swept_at IS NULL OR swept_at < now() - interval '1 hour')`;
const RETRY_SQL = `UPDATE memory.index_queue SET attempts = 0
  WHERE user_id = $1 AND attempts >= $2 AND queued_at < now() - interval '1 hour'`;

/** Queues up to `$2` rows of one source that have neither a chunk nor a queue row. */
function missingSql(source: string, id: string, from: string): string {
  return `INSERT INTO memory.index_queue (user_id, source, source_id)
    SELECT $1::text, '${source}', s.${id}::text FROM ${from}
      AND NOT EXISTS (SELECT 1 FROM memory.index_chunk c
        WHERE c.user_id = $1::text AND c.source = '${source}' AND c.source_id = s.${id}::text)
      AND NOT EXISTS (SELECT 1 FROM memory.index_queue q
        WHERE q.user_id = $1::text AND q.source = '${source}' AND q.source_id = s.${id}::text)
    LIMIT $2
    ON CONFLICT (user_id, source, source_id) DO NOTHING`;
}

/**
 * Queues up to `$2` turns whose taint_complete is not true (false, or NULL for a row from before
 * the column) while a chunk of theirs lacks `web`: those chunks were indexed before #169 and the
 * indexer, which now labels such a turn `web`, would write them differently (the document
 * version covers trust and taint). Once re-indexed no chunk lacks `web`, so the turn drops out.
 * Turns are never updated, so the trigger never queues them again.
 */
const RELABEL_SQL = `INSERT INTO memory.index_queue (user_id, source, source_id)
  SELECT $1::text, 'turn', s.id::text FROM history.interaction_turn s
  WHERE s.user_id = $1::text AND s.taint_complete IS NOT TRUE
    AND EXISTS (SELECT 1 FROM memory.index_chunk c
      WHERE c.user_id = $1::text AND c.source = 'turn' AND c.source_id = s.id::text
        AND NOT ('web' = ANY(c.taint)))
    AND NOT EXISTS (SELECT 1 FROM memory.index_queue q
      WHERE q.user_id = $1::text AND q.source = 'turn' AND q.source_id = s.id::text)
  LIMIT $2
  ON CONFLICT (user_id, source, source_id) DO NOTHING`;

/** Deletes up to `$2` chunk rows of one source whose source row no longer exists. */
function orphanSql(source: string, id: string, from: string): string {
  return `DELETE FROM memory.index_chunk WHERE id IN (
    SELECT c.id FROM memory.index_chunk c
    WHERE c.user_id = $1::text AND c.source = '${source}'
      AND NOT EXISTS (SELECT 1 FROM ${from} AND s.${id}::text = c.source_id)
    LIMIT $2)`;
}

/** Runs one statement per source with what is left of the SWEEP_MAX_ROWS budget; returns the rows. */
async function perSource(
  c: Db,
  userId: string,
  sql: (source: string, id: string, from: string) => string,
  sources: typeof SOURCE_ROWS,
): Promise<number> {
  let rows = 0;
  for (const [source, id, from] of sources) {
    if (rows >= SWEEP_MAX_ROWS) break;
    const res = await c.query(sql(source, id, from), [userId, SWEEP_MAX_ROWS - rows]);
    rows += res.rowCount ?? 0;
  }
  return rows;
}

/**
 * Deletes up to SWEEP_MAX_ROWS chunk rows of one user whose source row no longer exists (a delete
 * the trigger could not see). It reads source rows without locking them and locks only the chunk
 * rows it deletes.
 * @param c - a client inside the user's transaction (app.user_id set, advisory lock held).
 * @param userId - the user of that transaction; no other user's row is read or deleted.
 * @param rows - the sources to sweep (default: SOURCE_ROWS).
 * @returns how many chunk rows it deleted.
 */
export function sweepOrphans(
  c: Db,
  userId: string,
  rows: typeof SOURCE_ROWS = SOURCE_ROWS,
): Promise<number> {
  return perSource(c, userId, orphanSql, rows);
}

/**
 * Queues up to SWEEP_MAX_ROWS turns whose chunks carry a trust label from before #169 (see
 * RELABEL_SQL); the drain then replaces those chunks with `untrusted`, `web` ones. It reads turn
 * rows without locking them and takes only memory.index_queue rows, as the missing-source step.
 * @param c - a client inside the user's transaction (app.user_id set, advisory lock held).
 * @param userId - the user of that transaction.
 * @param rows - the sources in play; nothing is queued unless `turn` is one of them.
 * @returns how many turns it queued.
 */
export async function relabelUntrustedTurns(
  c: Db,
  userId: string,
  rows: typeof SOURCE_ROWS = SOURCE_ROWS,
): Promise<number> {
  if (!rows.some(([source]) => source === 'turn')) return 0;
  const res = await c.query(RELABEL_SQL, [userId, SWEEP_MAX_ROWS]);
  return res.rowCount ?? 0;
}

/**
 * Reconciles one user's index, at most once an hour (memory.index_state.swept_at). It queues up
 * to SWEEP_MAX_ROWS source rows that have neither chunks nor a queue row (an anti-join per
 * source; this catches writes that raced the creation of the state row), queues up to
 * SWEEP_MAX_ROWS turns whose chunks need the trust label of an incomplete turn, sets attempts back to 0
 * on queue rows with MAX_ATTEMPTS or more attempts that were queued more than one hour ago, and
 * deletes up to SWEEP_MAX_ROWS chunk rows whose source row no longer exists (a delete the trigger
 * could not see).
 * @param c - a client inside the user's transaction (app.user_id set, advisory lock held).
 * @param userId - the user of that transaction.
 * @param rows - the sources to sweep (default: SOURCE_ROWS).
 * @returns what the sweep did; `ran` is false when the user was swept within the hour.
 */
export async function sweep(
  c: Db,
  userId: string,
  rows: typeof SOURCE_ROWS = SOURCE_ROWS,
): Promise<SweepResult> {
  const claimed = await c.query(CLAIM_SQL, [userId]);
  if ((claimed.rowCount ?? 0) === 0)
    return { ran: false, queued: 0, relabeled: 0, retried: 0, orphans: 0 };
  const queued = await perSource(c, userId, missingSql, rows);
  const relabeled = await relabelUntrustedTurns(c, userId, rows);
  const retried = (await c.query(RETRY_SQL, [userId, MAX_ATTEMPTS])).rowCount ?? 0;
  const orphans = await sweepOrphans(c, userId, rows);
  return { ran: true, queued, relabeled, retried, orphans };
}
