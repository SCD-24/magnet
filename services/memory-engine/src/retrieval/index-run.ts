import { withUserContext } from '@magnet/db';
import type { SharedFilesStore } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { backfillStep } from './backfill.js';
import { batchLoader, FILE_ROWS, prepareFiles } from './file-source.js';
import type { FileExtractors, Prepared } from './file-source.js';
import { errorLabel, indexOne, MAX_ATTEMPTS } from './index-write.js';
import type { IndexOutcome } from './index-write.js';
import { SOURCE_ROWS } from './sources.js';
import type { Db } from './sources.js';
import { sweep, sweepOrphans } from './sweep.js';

export const MAX_USERS_PER_RUN = 200;
export const DRAIN_BATCH_ITEMS = 20;
export const DRAIN_MAX_ITEMS = 200;

export interface IndexRunDeps {
  logger: Logger;
  afterUser?: (userId: string) => Promise<void>;
  store?: SharedFilesStore;
  extract?: FileExtractors;
}

export interface IndexRunResult {
  users: number;
  failed: number;
  skipped: number;
}

type Counts = Record<IndexOutcome, number>;

interface Picked {
  source: string;
  source_id: string;
  queued_at: string;
}

interface Batch {
  picked: number;
  last: Picked | null;
  counts: Counts;
}

const LIST_SQL = 'SELECT user_id FROM memory.list_index_users($1)';
const ENSURE_SQL = `INSERT INTO memory.index_state (user_id) VALUES ($1)
  ON CONFLICT (user_id) DO NOTHING`;
const LOCK_TIMEOUT_SQL = "SET LOCAL lock_timeout = '500ms'";
const TRY_LOCK_SQL = `SELECT pg_try_advisory_xact_lock(hashtextextended('retrieval:' || $1, 0))
  AS held`;
const YOUNG_SQL = `SELECT 1 FROM memory.index_state
  WHERE user_id = $1 AND enabled_at > now() - interval '1 hour'`;
const PICK_SQL = `SELECT source, source_id, queued_at::text AS queued_at FROM memory.index_queue
  WHERE user_id = $1 AND attempts < $2 AND ($3::timestamptz IS NULL
    OR (queued_at, source, source_id) > ($3::timestamptz, $4::text, $5::text))
  ORDER BY queued_at, source, source_id LIMIT $6`;

export async function ensureUser(c: Db, userId: string): Promise<void> {
  await c.query(ENSURE_SQL, [userId]);
}

async function lockUser(c: Db, userId: string): Promise<boolean> {
  await c.query(LOCK_TIMEOUT_SQL);
  const res = await c.query<{ held: boolean }>(TRY_LOCK_SQL, [userId]);
  return res.rows[0]?.held === true;
}

function pickParams(userId: string, after: Picked | null): unknown[] {
  const cursor = [after?.queued_at ?? null, after?.source ?? null, after?.source_id ?? null];
  return [userId, MAX_ATTEMPTS, ...cursor, DRAIN_BATCH_ITEMS];
}

async function prepareNext(
  pool: pg.Pool,
  userId: string,
  after: Picked | null,
  deps: IndexRunDeps,
): Promise<Map<string, Prepared> | null> {
  if (deps.store === undefined) return null;
  const peeked = await withUserContext(pool, userId, async (c) => {
    await c.query(LOCK_TIMEOUT_SQL);
    return (await c.query<Picked>(PICK_SQL, pickParams(userId, after))).rows;
  });
  const files = peeked.filter((row) => row.source === 'file').map((row) => row.source_id);
  return prepareFiles(pool, deps.store, userId, files, deps);
}

async function drainBatch(
  c: Db,
  userId: string,
  after: Picked | null,
  deps: IndexRunDeps,
  prepared: Map<string, Prepared> | null,
): Promise<Batch | null> {
  if (!(await lockUser(c, userId))) return null;
  const picked = (await c.query<Picked>(PICK_SQL, pickParams(userId, after))).rows;
  const counts: Counts = { indexed: 0, skipped: 0, failed: 0 };
  const index = { logger: deps.logger, load: batchLoader(prepared) };
  for (const row of picked) {
    const item = { source: row.source, sourceId: row.source_id };
    counts[await indexOne(c, userId, item, index)] += 1;
  }
  return { picked: picked.length, last: picked.at(-1) ?? after, counts };
}

async function drain(pool: pg.Pool, userId: string, deps: IndexRunDeps): Promise<Counts | null> {
  const total: Counts = { indexed: 0, skipped: 0, failed: 0 };
  let after: Picked | null = null;
  for (let items = 0; items < DRAIN_MAX_ITEMS; items += DRAIN_BATCH_ITEMS) {
    const from: Picked | null = after;
    const prepared = await prepareNext(pool, userId, from, deps);
    const step = (c: Db): Promise<Batch | null> => drainBatch(c, userId, from, deps, prepared);
    const batch: Batch | null = await withUserContext(pool, userId, step);
    if (batch === null) return null;
    total.indexed += batch.counts.indexed;
    total.skipped += batch.counts.skipped;
    total.failed += batch.counts.failed;
    after = batch.last;
    if (batch.picked < DRAIN_BATCH_ITEMS) break;
  }
  return total;
}

function sourceRows(deps: IndexRunDeps): typeof SOURCE_ROWS {
  return deps.store === undefined ? SOURCE_ROWS : [...SOURCE_ROWS, FILE_ROWS];
}

function enqueue(
  pool: pg.Pool,
  userId: string,
  deps: IndexRunDeps,
): Promise<Record<string, unknown> | null> {
  return withUserContext(pool, userId, async (c) => {
    if (!(await lockUser(c, userId))) return null;
    const backfilled = await backfillStep(c, userId, sourceRows(deps));
    return { backfilled, sweep: await sweep(c, userId, sourceRows(deps)) };
  });
}

function firstHourOrphans(
  pool: pg.Pool,
  userId: string,
  deps: IndexRunDeps,
): Promise<number | null> {
  return withUserContext(pool, userId, async (c) => {
    if (!(await lockUser(c, userId))) return null;
    const young = await c.query(YOUNG_SQL, [userId]);
    return young.rows.length === 0 ? 0 : sweepOrphans(c, userId, sourceRows(deps));
  });
}

async function runUser(
  pool: pg.Pool,
  userId: string,
  deps: IndexRunDeps,
): Promise<'done' | 'skipped' | 'failed'> {
  try {
    const drained = await drain(pool, userId, deps);
    const queued = drained && (await enqueue(pool, userId, deps));
    const orphans = queued && (await firstHourOrphans(pool, userId, deps));
    if (!drained || !queued || orphans === null) return 'skipped';
    const done = { ...drained, ...queued, firstHourOrphans: orphans };
    const summary = { event: 'retrieval.index.user_done', userId, ...done };
    deps.logger.info(summary, 'index user done');
    return 'done';
  } catch (error) {
    const failure = { event: 'retrieval.index.user_failed', userId, error: errorLabel(error) };
    deps.logger.error(failure, 'index user failed');
    return 'failed';
  }
}

async function afterUser(userId: string, deps: IndexRunDeps): Promise<boolean> {
  try {
    await deps.afterUser?.(userId);
    return true;
  } catch (error) {
    const failure = {
      event: 'retrieval.index.after_user_failed',
      userId,
      error: errorLabel(error),
    };
    deps.logger.error(failure, 'index after-user hook failed');
    return false;
  }
}

export async function runIndexer(pool: pg.Pool, deps: IndexRunDeps): Promise<IndexRunResult> {
  const listed = await pool.query<{ user_id: string }>(LIST_SQL, [MAX_USERS_PER_RUN]);
  const result: IndexRunResult = { users: listed.rows.length, failed: 0, skipped: 0 };
  for (const { user_id: userId } of listed.rows) {
    const outcome = await runUser(pool, userId, deps);
    if (outcome === 'skipped') {
      result.skipped += 1;
      continue;
    }
    const hookOk = await afterUser(userId, deps);
    if (outcome === 'failed' || !hookOk) result.failed += 1;
  }
  return result;
}
