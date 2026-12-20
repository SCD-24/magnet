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
const MIN_WAIT_MINUTES = 30;
const WAIT_SPREAD_MINUTES = 60;
const MIN_WAIT_MS = MIN_WAIT_MINUTES * MS_PER_MINUTE;
const WAIT_SPREAD_MS = WAIT_SPREAD_MINUTES * MS_PER_MINUTE;
const HEX = 16;
const OFFSET_HEX_DIGITS = 8;

export interface UsageReportLoop {
  readonly enabled: boolean;
  stop(): Promise<void>;
}

export interface UsageReportLoopOptions {
  pool: pg.Pool;
  url: string | undefined;
  nodeEnv: string | undefined;
  version: string | undefined;
  license: Omit<LicenseDeps, 'pool'>;
  logger: Logger;
  post?: PostJson | undefined;
  now?: (() => number) | undefined;
  random?: (() => number) | undefined;
}

const DISABLED: UsageReportLoop = { enabled: false, stop: () => Promise.resolve() };

const codeOf = (err: unknown): { code?: string } => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? { code } : {};
};

export function sendOffsetSeconds(instanceId: string): number {
  const n = Number.parseInt(instanceId.slice(0, OFFSET_HEX_DIGITS), HEX);
  return Number.isNaN(n) ? 0 : n % SECONDS_PER_DAY;
}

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

export type TickResult =
  UsageReportResult | { attempted: false; reason: 'status_unreadable' | 'too_early' };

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

const waitMs = (random: () => number): number =>
  MIN_WAIT_MS + Math.floor(random() * WAIT_SPREAD_MS);

function mayStart(o: UsageReportLoopOptions): boolean {
  if (o.url === undefined || o.url.trim() === '' || o.nodeEnv !== 'production') return false;
  if (httpsUrlOf(o.url) !== undefined) return true;
  o.logger.warn({ event: 'usage_report.disabled', reason: 'url_not_https' }, 'usage report off');
  return false;
}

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
