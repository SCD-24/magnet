import { withUserContext } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { DEFAULT_PURGE_SETTINGS, DEFAULT_RETENTION_DAYS } from './work-item-purge-config.js';
import type { WorkItemPurgeSettings } from './work-item-purge-config.js';

const MS_PER_MINUTE = 60_000;

const PASS_LOCK = "SELECT pg_try_advisory_lock(hashtextextended('work-item-purge', 0)) AS got";
const PASS_UNLOCK = "SELECT pg_advisory_unlock(hashtextextended('work-item-purge', 0))";

const USER_PAGE = 100;

const PURGE_USERS = 'SELECT user_id FROM runtime.work_item_purge_users($1::interval, $2, $3)';

const PURGE_DONE = 'SELECT runtime.purge_done_work_items($1::interval) AS purged';

export const PURGE_BATCH = 500;

export const MAX_BATCHES_PER_USER = 200;

export interface WorkItemPurgeResult {
  users: number;
  items: number;
  failed: number;
}

export interface WorkItemPurgeSkipped {
  skipped: true;
}

function retentionInterval(retentionDays: number): string {
  return [String(Math.trunc(retentionDays)), 'days'].join(' ');
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'none';
}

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

function purgeBatch(pool: pg.Pool, retentionDays: number, userId: string): Promise<number> {
  return withUserContext(pool, userId, async (c) => {
    const res = await c.query<{ purged: number }>(PURGE_DONE, [retentionInterval(retentionDays)]);
    return res.rows[0]?.purged ?? 0;
  });
}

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

export interface WorkItemPurgeTimer {
  start(): void;
  stop(): void;
  run(): Promise<WorkItemPurgeResult | WorkItemPurgeSkipped | undefined>;
}

export interface WorkItemPurgeDeps {
  pool: pg.Pool;
  logger: Logger;
  settings?: WorkItemPurgeSettings;
}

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
      await holder.query(PASS_UNLOCK).catch(() => {
        broken = true;
      });
    }
  } finally {
    holder.release(broken);
  }
}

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

export function startWorkItemPurge(
  pool: pg.Pool,
  logger: Logger,
  settings: WorkItemPurgeSettings = DEFAULT_PURGE_SETTINGS,
): WorkItemPurgeTimer {
  const purge = createWorkItemPurgeTimer({ pool, logger, settings });
  purge.start();
  return purge;
}
