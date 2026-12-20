import { MAX_ATTEMPTS } from './index-write.js';
import { SOURCE_ROWS } from './sources.js';
import type { Db } from './sources.js';

export const SWEEP_MAX_ROWS = 1_000;

export interface SweepResult {
  ran: boolean;
  queued: number;
  relabeled: number;
  retried: number;
  orphans: number;
}

const CLAIM_SQL = `UPDATE memory.index_state SET swept_at = now()
  WHERE user_id = $1 AND (swept_at IS NULL OR swept_at < now() - interval '1 hour')`;
const RETRY_SQL = `UPDATE memory.index_queue SET attempts = 0
  WHERE user_id = $1 AND attempts >= $2 AND queued_at < now() - interval '1 hour'`;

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

function orphanSql(source: string, id: string, from: string): string {
  return `DELETE FROM memory.index_chunk WHERE id IN (
    SELECT c.id FROM memory.index_chunk c
    WHERE c.user_id = $1::text AND c.source = '${source}'
      AND NOT EXISTS (SELECT 1 FROM ${from} AND s.${id}::text = c.source_id)
    LIMIT $2)`;
}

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

export function sweepOrphans(
  c: Db,
  userId: string,
  rows: typeof SOURCE_ROWS = SOURCE_ROWS,
): Promise<number> {
  return perSource(c, userId, orphanSql, rows);
}

export async function relabelUntrustedTurns(
  c: Db,
  userId: string,
  rows: typeof SOURCE_ROWS = SOURCE_ROWS,
): Promise<number> {
  if (!rows.some(([source]) => source === 'turn')) return 0;
  const res = await c.query(RELABEL_SQL, [userId, SWEEP_MAX_ROWS]);
  return res.rowCount ?? 0;
}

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
