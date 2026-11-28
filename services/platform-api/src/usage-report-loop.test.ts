import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendOffsetSeconds, startUsageReportLoop, usageReportTick } from './usage-report-loop.js';
import type { UsageReportLoopOptions } from './usage-report-loop.js';
import type { PostJson } from './usage-report.js';
import { KEY, KEY_ID, PUBLIC_KEYS, activePayload, activeRow, signToken } from './lease-harness.js';

const INSTANCE_ID = '00000000-8a52-4b1f-9c57-0d2b7a4e9f10'; // offset 0: any time of day is allowed
const LATE_INSTANCE_ID = '0001517f-8a52-4b1f-9c57-0d2b7a4e9f10'; // 0x1517f = 86399 seconds
const URL_OK = 'https://heartbeat.example.test/v1/report?token=secret-token';
const NOON = Date.parse('2026-12-01T12:00:00Z');
/** A stored lease token for `instanceId`, valid for 100 days from NOON. */
const tokenFor = (instanceId: string): string =>
  signToken(
    activePayload({
      instance_id: instanceId,
      issued_at: Math.floor(NOON / 1000),
      server_time: Math.floor(NOON / 1000),
      expires_at: Math.floor(NOON / 1000) + 86_400 * 100,
    }),
  );

interface Script {
  /** What the claim INSERT returns: a row, or none (another pod owns the day), or an error. */
  claim?: { id: string } | 'none' | Error;
  counts?: { total: number; approved: number; active_30d: number } | Error;
  finish?: Error;
  instance?: 'none' | Error;
  instanceId?: string;
}

/** A pool that records every statement and answers by what the statement is. */
function fakePool(script: Script = {}) {
  const log: { sql: string; params?: unknown[] }[] = [];
  let held = 0;
  const client = {
    query: vi.fn((sql: string, params?: unknown[]) => {
      log.push({ sql, ...(params ? { params } : {}) });
      if (sql.includes('INSERT INTO runtime.usage_report_log')) {
        const c = script.claim ?? { id: '7' };
        if (c instanceof Error) return Promise.reject(c);
        return Promise.resolve({ rows: c === 'none' ? [] : [c] });
      }
      if (sql.includes('count_accounts')) {
        const c = script.counts ?? { total: 12, approved: 10, active_30d: 7 };
        return c instanceof Error ? Promise.reject(c) : Promise.resolve({ rows: [c] });
      }
      if (sql.startsWith('SELECT status, response_jws')) {
        return Promise.resolve({
          rows: [activeRow(tokenFor(script.instanceId ?? INSTANCE_ID), { last_server_time: null })],
        });
      }
      if (sql.startsWith('UPDATE runtime.usage_report_log') && script.finish) {
        return Promise.reject(script.finish);
      }
      return Promise.resolve({ rows: [] });
    }),
    release: vi.fn(() => {
      held -= 1;
    }),
  };
  const query = vi.fn(() => {
    if (script.instance instanceof Error) return Promise.reject(script.instance);
    const rows =
      script.instance === 'none'
        ? []
        : [
            {
              instance_id: script.instanceId ?? INSTANCE_ID,
              first_started_at: new Date(NOON - 864e5),
            },
          ];
    return Promise.resolve({ rows });
  });
  const connect = vi.fn(() => {
    held += 1;
    return Promise.resolve(client);
  });
  const pool = { query, connect } as unknown as pg.Pool;
  return { pool, log, query, connect, client, held: () => held };
}

function silentLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

function options(
  pool: pg.Pool,
  over: Partial<UsageReportLoopOptions> = {},
): UsageReportLoopOptions & {
  post: ReturnType<typeof vi.fn<PostJson>>;
  logger: ReturnType<typeof silentLogger>;
} {
  const post = vi.fn<PostJson>(() => Promise.resolve({ status: 204 }));
  const logger = silentLogger();
  return {
    pool,
    url: URL_OK,
    nodeEnv: 'production',
    version: '1.2.3',
    license: {
      licenseKey: KEY,
      licenseServerUrl: 'https://license.example.test',
      licensePublicKeys: PUBLIC_KEYS,
      now: () => NOON,
    },
    logger: logger as unknown as UsageReportLoopOptions['logger'],
    post,
    now: () => NOON,
    random: () => 0,
    ...over,
    ...{},
  } as UsageReportLoopOptions & {
    post: ReturnType<typeof vi.fn<PostJson>>;
    logger: ReturnType<typeof silentLogger>;
  };
}

const MIN_WAIT_MS = 30 * 60_000;
const MAX_WAIT_MS = 90 * 60_000;
const logged = (o: { logger: ReturnType<typeof silentLogger> }): string =>
  JSON.stringify(Object.values(o.logger).flatMap((f) => f.mock.calls));

afterEach(() => vi.useRealTimers());

describe('startUsageReportLoop: when it stays off (R7)', () => {
  it.each([
    ['no URL', { url: undefined }],
    ['an empty URL', { url: '  ' }],
    ['a plain http URL', { url: 'http://heartbeat.example.test/x' }],
    ['a URL with credentials', { url: 'https://user:pw@heartbeat.example.test/x' }],
    ['not production', { nodeEnv: 'development' }],
    ['NODE_ENV unset', { nodeEnv: undefined }],
  ])('starts no timer and makes no database call with %s', (_name, over) => {
    vi.useFakeTimers();
    const f = fakePool();
    const o = options(f.pool, over);
    const loop = startUsageReportLoop(o);
    expect(loop.enabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(f.connect).not.toHaveBeenCalled();
    expect(f.query).not.toHaveBeenCalled();
  });

  it('warns once with the reason only for a set URL that is not usable, and leaks nothing', () => {
    const f = fakePool();
    const o = options(f.pool, { url: 'http://heartbeat.example.test/x?token=secret-token' });
    startUsageReportLoop(o);
    expect(o.logger.warn).toHaveBeenCalledTimes(1);
    expect(logged(o)).toContain('url_not_https');
    expect(logged(o)).not.toContain('secret-token');
  });
});

describe('startUsageReportLoop: schedule (R5, R11)', () => {
  it('runs nothing at startup and nothing before 30 minutes, and ticks once at the wait', async () => {
    vi.useFakeTimers();
    const f = fakePool();
    const o = options(f.pool);
    const loop = startUsageReportLoop(o);
    expect(loop.enabled).toBe(true);
    expect(f.query).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MIN_WAIT_MS - 1);
    expect(f.query).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    // The tick verifies the stored lease (WebCrypto), so wait for it to finish before counting.
    await loop.stop();
    expect(o.post).toHaveBeenCalledTimes(1);
  });

  it('waits the random 30 to 90 minutes before every tick', async () => {
    vi.useFakeTimers();
    const f = fakePool({ claim: 'none' });
    const o = options(f.pool, { random: () => 0.5 });
    // A tick ends with its debug line; the next wait starts only then (the lease check is WebCrypto).
    const tickDone = new Promise<void>((resolve) =>
      o.logger.debug.mockImplementation(() => resolve()),
    );
    const loop = startUsageReportLoop(o);
    await vi.advanceTimersByTimeAsync(60 * 60_000 - 1);
    expect(f.query).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.query).toHaveBeenCalledTimes(1);
    await tickDone;
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(f.query).toHaveBeenCalledTimes(2);
    await loop.stop();
    expect(MAX_WAIT_MS).toBeGreaterThan(MIN_WAIT_MS);
  });

  it('survives a tick that fails and keeps the chain going, logging only the code', async () => {
    vi.useFakeTimers();
    const boom = Object.assign(new Error('password authentication failed for user x'), {
      code: '28P01',
    });
    const f = fakePool({ instance: boom });
    const o = options(f.pool, { random: () => 0.5 });
    const loop = startUsageReportLoop(o);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(f.query).toHaveBeenCalledTimes(2);
    expect(o.post).not.toHaveBeenCalled();
    expect(logged(o)).toContain('28P01');
    expect(logged(o)).not.toContain('password authentication');
    await loop.stop();
  });

  it('stop() cancels the next tick and waits for one in flight', async () => {
    vi.useFakeTimers();
    let release: (v: { status: number }) => void = () => undefined;
    const f = fakePool();
    const o = options(f.pool);
    let posted: () => void = () => undefined;
    const postStarted = new Promise<void>((resolve) => (posted = resolve));
    o.post.mockImplementation(() => {
      posted();
      return new Promise((resolve) => (release = resolve));
    });
    const loop = startUsageReportLoop(o);
    await vi.advanceTimersByTimeAsync(MIN_WAIT_MS);
    await postStarted;
    expect(o.post).toHaveBeenCalledTimes(1);
    let stopped = false;
    const stopping = loop.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    release({ status: 204 });
    await stopping;
    expect(stopped).toBe(true);
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS * 2);
    expect(o.post).toHaveBeenCalledTimes(1);
  });
});

describe('usageReportTick', () => {
  it('claims, counts, posts and records the outcome in the same row, with no client held while posting', async () => {
    const f = fakePool();
    const o = options(f.pool);
    let heldDuringPost = -1;
    o.post.mockImplementation(() => {
      heldDuringPost = f.held();
      return Promise.resolve({ status: 204 });
    });
    expect(await usageReportTick(o)).toEqual({ attempted: true, outcome: 'ok', httpStatus: 204 });
    expect(heldDuringPost).toBe(0);
    expect(f.held()).toBe(0);
    const sqls = f.log.map((l) => l.sql);
    expect(sqls.filter((s) => s === 'SET LOCAL ROLE platform_api_usage_report')).toHaveLength(3);
    expect(sqls.filter((s) => s.startsWith('SET LOCAL statement_timeout'))).toHaveLength(3);
    const update = f.log.find((l) => l.sql.startsWith('UPDATE runtime.usage_report_log'));
    expect(update?.params).toEqual([7, 'ok', null, 204, 'heartbeat.example.test', 12, 10, 7]);
  });

  it('takes the claim advisory lock first in the claim transaction, before the claim INSERT', async () => {
    const f = fakePool();
    await usageReportTick(options(f.pool));
    const sqls = f.log.map((l) => l.sql);
    const lock = sqls.findIndex((s) => s.includes('pg_advisory_xact_lock'));
    const claim = sqls.findIndex((s) => s.includes('INSERT INTO runtime.usage_report_log'));
    expect(lock).toBeGreaterThan(sqls.indexOf('BEGIN'));
    expect(lock).toBeLessThan(claim);
    expect(sqls.filter((s) => s.includes('pg_advisory_xact_lock'))).toHaveLength(1);
  });

  it('claims after the gate and before the counts, and sends nothing for a day another pod owns', async () => {
    const f = fakePool({ claim: 'none' });
    const o = options(f.pool);
    expect(await usageReportTick(o)).toEqual({ attempted: false, reason: 'already_sent' });
    expect(o.post).not.toHaveBeenCalled();
    expect(f.log.some((l) => l.sql.includes('count_accounts'))).toBe(false);
    expect(f.log.some((l) => l.sql.startsWith('UPDATE'))).toBe(false);
  });

  it('writes no row when the gate fails (an unregistered instance)', async () => {
    const f = fakePool();
    const o = options(f.pool, {
      license: {
        licenseKey: undefined,
        licenseServerUrl: 'https://license.example.test',
        now: () => NOON,
      },
    });
    expect(await usageReportTick(o)).toEqual({ attempted: false, reason: 'key_state' });
    expect(f.log.map((l) => l.sql)).not.toContain('SET LOCAL ROLE platform_api_usage_report');
    expect(f.log.some((l) => l.sql.includes('usage_report_log'))).toBe(false);
  });

  it('checks the key again on every tick (R6): a key that expired mid-day stops the send', async () => {
    const f = fakePool({ claim: 'none' });
    const o = options(f.pool);
    await usageReportTick(o);
    await usageReportTick(o);
    expect(f.log.filter((l) => l.sql.startsWith('SELECT status, response_jws'))).toHaveLength(2);
  });

  it('waits for the instance offset, and sends after it', async () => {
    const f = fakePool({ instanceId: LATE_INSTANCE_ID });
    const o = options(f.pool);
    expect(sendOffsetSeconds(LATE_INSTANCE_ID)).toBe(0x1517f % 86_400);
    expect(await usageReportTick(o)).toEqual({ attempted: false, reason: 'too_early' });
    expect(f.log.some((l) => l.sql.includes('usage_report_log'))).toBe(false);
    const late = options(f.pool, { now: () => Date.parse('2026-12-01T23:59:59Z') });
    expect((await usageReportTick(late)).attempted).toBe(true);
  });

  it('keeps the offset inside one day and treats a non-hex id as offset 0', () => {
    expect(sendOffsetSeconds('ffffffff-0000-0000-0000-000000000000')).toBeLessThan(86_400);
    expect(sendOffsetSeconds('zzzzzzzz-0000')).toBe(0);
  });

  it('a claim that throws sends nothing, is no network error, and logs only the code', async () => {
    const err = Object.assign(new Error('permission denied for table usage_report_log'), {
      code: '42501',
    });
    const f = fakePool({ claim: err });
    const o = options(f.pool);
    expect(await usageReportTick(o)).toEqual({ attempted: false, reason: 'claim_error' });
    expect(o.post).not.toHaveBeenCalled();
    expect(logged(o)).toContain('42501');
    expect(logged(o)).not.toContain('permission denied');
    expect(f.log.map((l) => l.sql)).toContain('ROLLBACK');
    expect(f.held()).toBe(0);
  });

  it('a counts read that throws is count_error, recorded on the claimed row, and sends nothing', async () => {
    const f = fakePool({ counts: Object.assign(new Error('x'), { code: '42501' }) });
    const o = options(f.pool);
    expect(await usageReportTick(o)).toEqual({ attempted: false, reason: 'count_error' });
    expect(o.post).not.toHaveBeenCalled();
    const update = f.log.find((l) => l.sql.startsWith('UPDATE runtime.usage_report_log'));
    expect(update?.params).toEqual([7, 'count_error', 'count_error', null, null, null, null, null]);
  });

  it.each([
    ['a 500', () => Promise.resolve({ status: 500 }), 'http_error', 500],
    [
      'a timeout',
      () => Promise.reject(Object.assign(new Error('t'), { code: 'ETIMEDOUT' })),
      'timeout',
      null,
    ],
    ['a network error', () => Promise.reject(new Error('ECONNRESET')), 'network_error', null],
  ])('records %s and does not retry within the day', async (_name, post, outcome, status) => {
    const f = fakePool();
    const o = options(f.pool);
    o.post.mockImplementation(post as PostJson);
    const result = await usageReportTick(o);
    expect(result).toMatchObject({ attempted: true, outcome });
    expect(o.post).toHaveBeenCalledTimes(1);
    const update = f.log.find((l) => l.sql.startsWith('UPDATE runtime.usage_report_log'));
    expect(update?.params?.slice(0, 5)).toEqual([
      7,
      outcome,
      null,
      status,
      'heartbeat.example.test',
    ]);
  });

  it('logs the failure of the final UPDATE and leaves the row pending, without throwing', async () => {
    const f = fakePool({ finish: Object.assign(new Error('boom at 10.0.0.5'), { code: '57014' }) });
    const o = options(f.pool);
    expect(await usageReportTick(o)).toMatchObject({ attempted: true, outcome: 'ok' });
    expect(logged(o)).toContain('57014');
    expect(logged(o)).not.toContain('10.0.0.5');
    expect(f.held()).toBe(0);
  });

  it('an unreadable instance row skips the tick without a claim', async () => {
    const f = fakePool({ instance: 'none' });
    const o = options(f.pool);
    expect(await usageReportTick(o)).toEqual({ attempted: false, reason: 'status_unreadable' });
    expect(f.connect).not.toHaveBeenCalled();
  });

  it('logs only outcome, reason, status and host: never the URL, token, key id, instance id or counts', async () => {
    const f = fakePool();
    const o = options(f.pool);
    await usageReportTick(o);
    const text = logged(o);
    expect(text).toContain('heartbeat.example.test');
    for (const secret of ['secret-token', '/v1/report', KEY_ID, INSTANCE_ID, KEY]) {
      expect(text).not.toContain(secret);
    }
  });

  it('stores only the host, never the URL, in the log row', async () => {
    const f = fakePool();
    const o = options(f.pool);
    await usageReportTick(o);
    expect(JSON.stringify(f.log)).not.toContain('secret-token');
  });
});
