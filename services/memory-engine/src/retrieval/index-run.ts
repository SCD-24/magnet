/**
 * The indexer run: per user with index work, drain the queue into chunks, then queue what the
 * backfill and the sweep find. Every statement of a user runs inside that user's context
 * (app.user_id), so row-level security keeps users apart.
 *
 * LOCK ORDER: the per-user advisory lock (only the indexer takes it; a try-lock, so a second
 * replica skips the user), then the source's memory.index_queue row (FOR UPDATE SKIP LOCKED in
 * the drain), then memory.index_chunk. The indexer never locks a source row. Every transaction
 * sets lock_timeout, and the drain commits after at most DRAIN_BATCH_ITEMS items, so a source
 * write never deadlocks with the indexer; it may wait for at most one drain batch.
 *
 * The ENQUEUE transaction holds no queue row of the drain. What it queues is committed before any
 * run indexes it, so a source delete always finds either a committed queue row or none.
 *
 * FIRST HOUR: the delete trigger leaves a tombstone only for a user who has a memory.index_state
 * row. A source delete that starts before that row exists and commits after the backfill and the
 * drain have indexed the source leaves chunks and no tombstone. So for a user whose state row is
 * less than one hour old, every run ends with one more transaction that deletes that user's
 * orphan chunks (sweepOrphans); after the hour the hourly sweep does it. It takes the same
 * advisory lock, then only memory.index_chunk rows of sources that no longer exist, never a
 * source row. Remaining limit: such chunks can stay for one run interval, and only at the user's
 * first index start. A run reaches only the users memory.list_index_users names: when such a
 * delete commits after the user's last listed run of that hour, its chunks stay until the next
 * run that lists the user, at the latest the hourly sweep.
 */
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

/** Most users one run takes from memory.list_index_users. */
export const MAX_USERS_PER_RUN = 200;
/** Most queue items one drain transaction indexes. */
export const DRAIN_BATCH_ITEMS = 20;
/** Most queue items one run drains for one user. */
export const DRAIN_MAX_ITEMS = 200;

/** Dependencies of runIndexer. */
export interface IndexRunDeps {
  logger: Logger;
  /** Runs for a user after that user's transactions have ended, outside all transactions. */
  afterUser?: (userId: string) => Promise<void>;
  /** The shared-files object store; without it files are not indexed and their rows are cleared. */
  store?: SharedFilesStore;
  /** Replaces the text and PDF extractors of the files source (tests). */
  extract?: FileExtractors;
}

/** Result of one run: the users listed, those that failed and those another replica held. */
export interface IndexRunResult {
  users: number;
  failed: number;
  skipped: number;
}

type Counts = Record<IndexOutcome, number>;

interface Picked {
  source: string;
  source_id: string;
  /** As text: a JavaScript Date would drop the microseconds the cursor compares. */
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

/**
 * Makes a user indexed: inserts their memory.index_state row unless they have one. The backfill
 * starts with that row.
 * @param c - a client inside the user's transaction (app.user_id set).
 * @param userId - the user of that transaction.
 */
export async function ensureUser(c: Db, userId: string): Promise<void> {
  await c.query(ENSURE_SQL, [userId]);
}

/** Starts an indexer transaction: lock_timeout, then the user's try-lock. False: skip the user. */
async function lockUser(c: Db, userId: string): Promise<boolean> {
  await c.query(LOCK_TIMEOUT_SQL);
  const res = await c.query<{ held: boolean }>(TRY_LOCK_SQL, [userId]);
  return res.rows[0]?.held === true;
}

/** The parameters of PICK_SQL: the next DRAIN_BATCH_ITEMS items of the user after `after`. */
function pickParams(userId: string, after: Picked | null): unknown[] {
  const cursor = [after?.queued_at ?? null, after?.source ?? null, after?.source_id ?? null];
  return [userId, MAX_ATTEMPTS, ...cursor, DRAIN_BATCH_ITEMS];
}

/**
 * Prepares the `file` items of the next drain batch, null without a store. The items are peeked
 * with PICK_SQL in a short transaction that takes no lock and is closed before the files are
 * read and fetched (prepareFiles), so no fetch runs while a transaction or a lock is held.
 */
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

/** One drain transaction: the next DRAIN_BATCH_ITEMS items after `after`, oldest first. */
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

/** Drains up to DRAIN_MAX_ITEMS items in transactions of DRAIN_BATCH_ITEMS; null: lock not held. */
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

/** The sources a run backfills and sweeps: files too, only when a store is configured. */
function sourceRows(deps: IndexRunDeps): typeof SOURCE_ROWS {
  return deps.store === undefined ? SOURCE_ROWS : [...SOURCE_ROWS, FILE_ROWS];
}

/** The ENQUEUE transaction: one backfill step, then the sweep; null: lock not held. */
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

/**
 * The FIRST HOUR transaction: the orphan sweep, only for a user whose state row is less than one
 * hour old (0 otherwise); null: lock not held.
 */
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

/** One user's transactions. A failure, a lock timeout included, is logged and retried next run. */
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

/** Runs the optional hook outside all transactions; a throw is logged and reported as false. */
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

/**
 * Runs the indexer once over the users memory.list_index_users names. Per user: DRAIN the queue
 * in transactions of at most DRAIN_BATCH_ITEMS items, up to DRAIN_MAX_ITEMS, oldest first; then
 * one ENQUEUE transaction (a backfill step, then the sweep); then one FIRST HOUR transaction
 * (the orphan sweep, only while the user's state row is less than one hour old); then, outside
 * all transactions, the optional `afterUser` hook. Every transaction sets lock_timeout; each
 * DRAIN, ENQUEUE and FIRST HOUR transaction takes the user's advisory try-lock: when another
 * replica holds it the user is skipped without an error and without the hook. With a store, the
 * `file` items of each drain batch are prepared before its transaction (prepareNext), in short
 * transactions that take no lock, and files are backfilled and swept too. One user's failure, or
 * a hook that throws, is logged and the run goes on. Logs carry
 * counts and ids, never content.
 * @param pool - connection pool of the service.
 * @param deps - the logger, the optional per-user hook and the optional object store.
 * @returns how many users were listed, failed and were skipped.
 */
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
