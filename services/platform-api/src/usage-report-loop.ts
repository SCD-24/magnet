/**
 * Schedules the daily usage report (#977 phase 2, slice F2b). Off unless every start rule holds
 * (decision R7): MAGNET_LICENSE_HEARTBEAT_URL is set to an `https://` URL without credentials and
 * NODE_ENV is `production`. Then a `setTimeout` chain wakes every 30 to 90 minutes, never at
 * startup, and each wake makes at most one attempt for the UTC day. The database decides whether
 * the day is taken (`usage-report-store.ts`), so a restart, a second replica or a crash loop
 * cannot send twice. Nothing here runs on the request path, a failed day is not retried, and
 * nothing the receiver says changes the schedule. Logs hold only the outcome, a reason, the HTTP
 * status and the receiver host: not the URL, the body, the key, the key id, the instance id or a
 * database error message (only its Postgres code).
 */
import type pg from 'pg';
import type { LicenseStatus, Logger } from '@magnet/service-kit';
import { readLicenseForReport } from './license-status.js';
import type { LicenseDeps } from './license-status.js';
import {
  claimUsageReportDay,
  finishUsageReport,
  readAccountCounts,
  type FinishedReport,
} from './usage-report-store.js';
import {
  httpsUrlOf,
  postJsonOverHttps,
  sendUsageReport,
  type AccountCounts,
  type PostJson,
  type UsageReportResult,
} from './usage-report.js';

const SECONDS_PER_DAY = 86_400;
const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = SECONDS_PER_DAY * MS_PER_SECOND;
/** The wait before every tick: 30 to 90 minutes. Spreads load only; it is not a security control. */
const MIN_WAIT_MINUTES = 30;
const WAIT_SPREAD_MINUTES = 60;
const MIN_WAIT_MS = MIN_WAIT_MINUTES * MS_PER_MINUTE;
const WAIT_SPREAD_MS = WAIT_SPREAD_MINUTES * MS_PER_MINUTE;
const HEX = 16;
const OFFSET_HEX_DIGITS = 8;

/** Handle to the loop. */
export interface UsageReportLoop {
  /** Whether a timer is scheduled. */
  readonly enabled: boolean;
  /** Cancel the next tick and wait for one in flight. */
  stop(): Promise<void>;
}

/** Options of {@link startUsageReportLoop}. */
export interface UsageReportLoopOptions {
  pool: pg.Pool;
  /** MAGNET_LICENSE_HEARTBEAT_URL; unset or empty means off. */
  url: string | undefined;
  /** `process.env.NODE_ENV`. */
  nodeEnv: string | undefined;
  /** MAGNET_VERSION. */
  version: string | undefined;
  /** What the license check needs besides the pool (the key and the clock). */
  license: Omit<LicenseDeps, 'pool'>;
  logger: Logger;
  /** Test seams. */
  post?: PostJson | undefined;
  now?: (() => number) | undefined;
  random?: (() => number) | undefined;
}

const DISABLED: UsageReportLoop = { enabled: false, stop: () => Promise.resolve() };

/** The Postgres error code of `err` as a log field, or nothing. Never the message. */
const codeOf = (err: unknown): { code?: string } => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? { code } : {};
};

/**
 * Seconds after 00:00 UTC from which this instance may send on a day. It spreads instances over
 * the day; a pod that was down at its moment sends later the same day.
 * @param instanceId - `runtime.instance.instance_id` (a uuid).
 */
export function sendOffsetSeconds(instanceId: string): number {
  const n = Number.parseInt(instanceId.slice(0, OFFSET_HEX_DIGITS), HEX);
  return Number.isNaN(n) ? 0 : n % SECONDS_PER_DAY;
}

/** How a finished attempt is written to its row, or undefined for a result that has no row. */
function finishedOf(
  result: UsageReportResult,
  host: string,
  counts: AccountCounts | undefined,
): FinishedReport | undefined {
  if (result.attempted) {
    const { outcome, httpStatus } = result;
    return { outcome, reason: null, httpStatus: httpStatus ?? null, host, counts: counts ?? null };
  }
  if (result.reason === 'count_error' || result.reason === 'bad_counts') {
    return {
      outcome: result.reason,
      reason: result.reason,
      httpStatus: null,
      host: null,
      counts: null,
    };
  }
  return undefined;
}

/** What one tick did, for the tests. */
export type TickResult =
  UsageReportResult | { attempted: false; reason: 'status_unreadable' | 'too_early' };

/**
 * One tick: read the key status again (R6), wait for this instance's offset, claim the day, count,
 * post, record. Never throws.
 * @param o - the loop options, with the URL already checked.
 */
export async function usageReportTick(o: UsageReportLoopOptions): Promise<TickResult> {
  const now = o.now ?? Date.now;
  const read = await readLicenseForReport({ ...o.license, pool: o.pool, logger: o.logger });
  if (read === undefined) return { attempted: false, reason: 'status_unreadable' };
  const sinceMidnight = Math.floor((now() % MS_PER_DAY) / MS_PER_SECOND);
  if (sinceMidnight < sendOffsetSeconds(read.instance.instanceId)) {
    return { attempted: false, reason: 'too_early' };
  }
  return attemptDay(o, read.status, read.instance);
}

/** The claimed send and the write of its outcome. */
async function attemptDay(
  o: UsageReportLoopOptions,
  status: LicenseStatus,
  instance: { instanceId: string; firstStartedAt: Date },
): Promise<UsageReportResult> {
  const seen: { rowId?: number | undefined; counts?: AccountCounts | undefined } = {};
  const result = await sendUsageReport({
    ...{ url: o.url, nodeEnv: o.nodeEnv, status, instance, version: o.version, now: o.now },
    logger: o.logger,
    post: o.post ?? postJsonOverHttps(),
    claim: async () => {
      seen.rowId = await claimUsageReportDay(o.pool);
      return seen.rowId !== undefined;
    },
    countAccounts: async () => (seen.counts = await readAccountCounts(o.pool)),
  });
  const host = httpsUrlOf(o.url ?? '')?.host ?? '';
  if (seen.rowId !== undefined) await record(o, seen.rowId, result, host, seen.counts);
  return result;
}

/** Write the outcome; a failure leaves the row `pending`, which still counts as the day's attempt. */
async function record(
  o: UsageReportLoopOptions,
  id: number,
  result: UsageReportResult,
  host: string,
  counts: AccountCounts | undefined,
): Promise<void> {
  const done = finishedOf(result, host, counts);
  if (done === undefined) return;
  try {
    await finishUsageReport(o.pool, id, done);
  } catch (err) {
    o.logger.warn(
      { event: 'usage_report.finish_failed', ...codeOf(err) },
      'usage report not recorded',
    );
  }
}

/** One tick that logs and swallows every error, so the chain goes on (R11). */
async function safeTick(o: UsageReportLoopOptions): Promise<void> {
  try {
    const result = await usageReportTick(o);
    o.logger.debug({ event: 'usage_report.tick', outcome: describe(result) }, 'usage report tick');
  } catch (err) {
    o.logger.warn(
      { event: 'usage_report.tick_failed', ...codeOf(err) },
      'usage report tick failed',
    );
  }
}

const describe = (r: TickResult): string => (r.attempted ? r.outcome : r.reason);

/** The wait before the next tick: 30 to 90 minutes. */
const waitMs = (random: () => number): number =>
  MIN_WAIT_MS + Math.floor(random() * WAIT_SPREAD_MS);

/** Whether the loop may start, and the one warning for a URL that is set but unusable (R7). */
function mayStart(o: UsageReportLoopOptions): boolean {
  if (o.url === undefined || o.url.trim() === '' || o.nodeEnv !== 'production') return false;
  if (httpsUrlOf(o.url) !== undefined) return true;
  o.logger.warn({ event: 'usage_report.disabled', reason: 'url_not_https' }, 'usage report off');
  return false;
}

/**
 * Start the loop, or return a disabled handle with no timer and no database call.
 * @param o - pool, URL, environment and logger.
 */
export function startUsageReportLoop(o: UsageReportLoopOptions): UsageReportLoop {
  if (!mayStart(o)) return DISABLED;
  const random = o.random ?? Math.random;
  const state: { stopped: boolean; timer?: NodeJS.Timeout; inFlight: Promise<void> } = {
    stopped: false,
    inFlight: Promise.resolve(),
  };
  const schedule = (): void => {
    if (state.stopped) return;
    state.timer = setTimeout(() => {
      state.inFlight = safeTick(o).finally(schedule);
    }, waitMs(random));
    state.timer.unref();
  };
  schedule();
  o.logger.info({ event: 'usage_report.started' }, 'usage report loop started');
  return {
    enabled: true,
    stop: async () => {
      state.stopped = true;
      clearTimeout(state.timer);
      await state.inFlight;
    },
  };
}
