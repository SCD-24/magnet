import { withUserContext } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { DEFAULT_PURGE_SETTINGS, DEFAULT_RETENTION_DAYS } from './work-item-purge-config.js';
import type { WorkItemPurgeSettings } from './work-item-purge-config.js';

const MS_PER_MINUTE = 60_000;

/** Session advisory lock: one pass at a time across all agent-runtime replicas. */
const PASS_LOCK = "SELECT pg_try_advisory_lock(hashtextextended('work-item-purge', 0)) AS got";
const PASS_UNLOCK = "SELECT pg_advisory_unlock(hashtextextended('work-item-purge', 0))";

/** Users read per page of the lister (the function caps a page at 500). */
const USER_PAGE = 100;

/** The users with a done item past the retention, after `$3` (NULL for the first page). */
const PURGE_USERS = 'SELECT user_id FROM runtime.work_item_purge_users($1::interval, $2, $3)';

/**
 * Delete one batch of a tenant's done items past the retention (0260, bounded by 0291). Runs in
 * that tenant's context.
 */
const PURGE_DONE = 'SELECT runtime.purge_done_work_items($1::interval) AS purged';

/** Rows one call of the purge function deletes at most (0291). A full batch means "maybe more". */
export const PURGE_BATCH = 500;

/** Batches one user gets in one pass, so a huge backlog cannot hold the pass for long (100 000 items). */
export const MAX_BATCHES_PER_USER = 200;

/** What one purge pass did. */
export interface WorkItemPurgeResult {
  /** Users whose purge ran. */
  users: number;
  /** Done items deleted, with their facts and access rows (cascade). */
  items: number;
  /** Users whose purge failed; the rest were still purged. */
  failed: number;
}

/** A pass that found another replica running one. */
export interface WorkItemPurgeSkipped {
  skipped: true;
}

/** The Postgres interval text for a whole number of days, e.g. `30 days`. */
function retentionInterval(retentionDays: number): string {
  return [String(Math.trunc(retentionDays)), 'days'].join(' ');
}

/** The SQLSTATE of a database error, else 'none'. Never the message: it can name a row. */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'none';
}

/** One page of user ids after `after`. */
async function usersAfter(
  pool: pg.Pool,
  retentionDays: number,
  after: string | null,
): Promise<string[]> {
  const res = await pool.query<{ user_id: string }>(PURGE_USERS, [
    retentionInterval(retentionDays),
    USER_PAGE,
    after,
  ]);
  return res.rows.map((r) => r.user_id);
}

/** One batch for `userId`, in a transaction of its own under that user's tenant context. */
function purgeBatch(pool: pg.Pool, retentionDays: number, userId: string): Promise<number> {
  return withUserContext(pool, userId, async (c) => {
    const res = await c.query<{ purged: number }>(PURGE_DONE, [retentionInterval(retentionDays)]);
    return res.rows[0]?.purged ?? 0;
  });
}

/**
 * Purge one user's done items and add to `result`; a failure is counted (and reported by code).
 * Each call of the function deletes one batch in a transaction of its own, so no statement is long
 * and a failure keeps the batches already committed. It goes on while a batch is full, up to
 * {@link MAX_BATCHES_PER_USER}; a user with more left is listed again by the next pass.
 */
async function purgeUser(
  pool: pg.Pool,
  retentionDays: number,
  userId: string,
  result: WorkItemPurgeResult,
  codes: Set<string>,
): Promise<void> {
  try {
    for (let batch = 0; batch < MAX_BATCHES_PER_USER; batch += 1) {
      const n = await purgeBatch(pool, retentionDays, userId);
      result.items += n;
      if (n < PURGE_BATCH) break;
    }
    result.users += 1;
  } catch (error) {
    result.failed += 1;
    codes.add(errorCode(error));
  }
}

/**
 * One pass: list the users that have done items past the retention, then purge each in a
 * transaction of its own under that user's tenant context. One user's failure is counted; it
 * does not stop the others. Failures are logged once, with the count and the SQLSTATE codes:
 * never a user id, item text or error message. A failure of the lister itself is thrown.
 * @param pool - database pool of agent-runtime.
 * @param logger - service logger.
 * @param retentionDays - days after done_at that a done item is deleted.
 * @returns the counts of the pass.
 */
export async function purgeDoneWorkItems(
  pool: pg.Pool,
  logger: Logger,
  retentionDays: number = DEFAULT_RETENTION_DAYS,
): Promise<WorkItemPurgeResult> {
  const result: WorkItemPurgeResult = { users: 0, items: 0, failed: 0 };
  const codes = new Set<string>();
  let after: string | null = null;
  for (;;) {
    const page = await usersAfter(pool, retentionDays, after);
    for (const userId of page) await purgeUser(pool, retentionDays, userId, result, codes);
    const last = page.at(-1);
    if (page.length < USER_PAGE || last === undefined) break;
    after = last;
  }
  if (result.failed > 0) {
    logger.error(
      { event: 'work_item.purge_user_failed', failed: result.failed, codes: [...codes] },
      'purge of done work items failed for some users',
    );
  }
  return result;
}

/** The periodic purge of done work items. */
export interface WorkItemPurgeTimer {
  start(): void;
  stop(): void;
  /**
   * One pass now; never throws. A pass already running here is not started a second time
   * (same promise); one running on another replica makes this return `{ skipped: true }`.
   */
  run(): Promise<WorkItemPurgeResult | WorkItemPurgeSkipped | undefined>;
}

/** Dependencies of the purge timer. */
export interface WorkItemPurgeDeps {
  pool: pg.Pool;
  logger: Logger;
  /** Defaults to {@link DEFAULT_PURGE_SETTINGS}. */
  settings?: WorkItemPurgeSettings;
}

/** Run the pass while holding the cross-replica lock; skipped when another replica holds it. */
async function lockedPass(
  deps: WorkItemPurgeDeps,
  retentionDays: number,
): Promise<WorkItemPurgeResult | WorkItemPurgeSkipped> {
  const holder = await deps.pool.connect();
  let broken = false;
  try {
    const lock = await holder.query<{ got: boolean }>(PASS_LOCK);
    if (lock.rows[0]?.got !== true) return { skipped: true };
    try {
      return await purgeDoneWorkItems(deps.pool, deps.logger, retentionDays);
    } finally {
      // A lock that cannot be released with its session is released by dropping the session.
      await holder.query(PASS_UNLOCK).catch(() => {
        broken = true;
      });
    }
  } finally {
    holder.release(broken);
  }
}

/** One pass that never throws: counts are logged when anything was purged or failed. */
async function safePass(
  deps: WorkItemPurgeDeps,
  retentionDays: number,
): Promise<WorkItemPurgeResult | WorkItemPurgeSkipped | undefined> {
  try {
    const result = await lockedPass(deps, retentionDays);
    if ('skipped' in result) return result;
    if (result.items > 0 || result.failed > 0) {
      deps.logger.info({ event: 'work_item.purged', ...result }, 'purged done work items');
    }
    return result;
  } catch (error) {
    deps.logger.error(
      { event: 'work_item.purge_failed', code: errorCode(error) },
      'purge of done work items failed',
    );
    return undefined;
  }
}

/**
 * Run `purgeDoneWorkItems` at start and then every `intervalMinutes` (unref'd, so it never keeps
 * the process alive). Replicas take turns through a session advisory lock; the delete is also
 * idempotent, so a lost lock costs nothing but duplicate work.
 * @param deps - pool, logger and settings.
 * @returns start, stop and run controls.
 */
export function createWorkItemPurgeTimer(deps: WorkItemPurgeDeps): WorkItemPurgeTimer {
  const settings = deps.settings ?? DEFAULT_PURGE_SETTINGS;
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<WorkItemPurgeResult | WorkItemPurgeSkipped | undefined> | undefined;
  const run = (): Promise<WorkItemPurgeResult | WorkItemPurgeSkipped | undefined> => {
    running ??= safePass(deps, settings.retentionDays).finally(() => {
      running = undefined;
    });
    return running;
  };
  return {
    run,
    start() {
      if (timer !== undefined || !settings.enabled) return;
      void run();
      timer = setInterval(() => void run(), settings.intervalMinutes * MS_PER_MINUTE);
      timer.unref();
    },
    stop() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
  };
}

/**
 * Start the purge timer; the runtime stops it on close. With `settings.enabled` false nothing
 * runs (kill switch).
 */
export function startWorkItemPurge(
  pool: pg.Pool,
  logger: Logger,
  settings: WorkItemPurgeSettings = DEFAULT_PURGE_SETTINGS,
): WorkItemPurgeTimer {
  const purge = createWorkItemPurgeTimer({ pool, logger, settings });
  purge.start();
  return purge;
}
