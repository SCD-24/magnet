import { EventEmitter } from 'node:events';
import type https from 'node:https';
import type { LicenseClaims, LicenseStatus } from '@magnet/service-kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  USAGE_REPORT_ACCOUNT_KEYS,
  USAGE_REPORT_KEYS,
  USAGE_REPORT_TIMEOUT_MS,
  buildUsageReport,
  postJsonOverHttps,
  sendUsageReport,
} from './usage-report.js';
import type { PostJson, UsageReportDeps } from './usage-report.js';

const NOW = Date.parse('2026-12-01T00:00:00Z');
const URL_OK = 'https://heartbeat.example.test/v1/report';
const claims: LicenseClaims = {
  keyId: 'key-1',
  holder: 'Example Org',
  tier: 'paid',
  maxAccounts: 50,
  issuedAt: 1,
  expiresAt: 2,
  offline: false,
};
const valid: LicenseStatus = { state: 'valid', claims };

function deps(over: Partial<UsageReportDeps> = {}) {
  const post = vi.fn<PostJson>(() => Promise.resolve({ status: 204 }));
  const countAccounts = vi.fn(() => Promise.resolve({ total: 12, approved: 10, active_30d: 7 }));
  const all: UsageReportDeps = {
    url: URL_OK,
    nodeEnv: 'production',
    status: valid,
    instance: {
      instanceId: '3f6c1d0e-8a52-4b1f-9c57-0d2b7a4e9f10',
      firstStartedAt: new Date(NOW - 864e5),
    },
    version: '1.2.3',
    countAccounts,
    post,
    now: () => NOW,
    ...over,
  };
  return { all, post, countAccounts };
}

afterEach(() => vi.useRealTimers());

describe('sendUsageReport: when nothing is sent', () => {
  it('sends the report when every condition holds, with exactly the documented body', async () => {
    const { all, post } = deps();
    expect(await sendUsageReport(all)).toEqual({ attempted: true, outcome: 'ok', httpStatus: 204 });
    expect(post).toHaveBeenCalledTimes(1);
    const [url, body, timeout] = post.mock.calls[0] as [URL, string, number];
    expect(url.href).toBe(URL_OK);
    expect(timeout).toBe(USAGE_REPORT_TIMEOUT_MS);
    const parsed = JSON.parse(body) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual([...USAGE_REPORT_KEYS]);
    expect(Object.keys(parsed.accounts as object)).toEqual([...USAGE_REPORT_ACCOUNT_KEYS]);
    expect(parsed).toEqual({
      schema: 1,
      instance_id: '3f6c1d0e-8a52-4b1f-9c57-0d2b7a4e9f10',
      key_id: 'key-1',
      version: '1.2.3',
      first_started_at: new Date(NOW - 864e5).toISOString(),
      sent_at: new Date(NOW).toISOString(),
      accounts: { total: 12, approved: 10, active_30d: 7 },
    });
  });

  it('is on for grace too', async () => {
    const { all, post } = deps({ status: { state: 'grace', claims, graceEndsAt: 9 } });
    expect((await sendUsageReport(all)).attempted).toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, '', '   '])(
    'sends nothing when the URL is %j (no default URL)',
    async (url) => {
      const { all, post, countAccounts } = deps({ url });
      expect(await sendUsageReport(all)).toEqual({ attempted: false, reason: 'no_url' });
      expect(post).not.toHaveBeenCalled();
      expect(countAccounts).not.toHaveBeenCalled();
    },
  );

  it.each([
    'http://heartbeat.example.test/x',
    'ftp://heartbeat.example.test/x',
    'heartbeat.example.test/x',
    'not a url',
    'https://user:pw@heartbeat.example.test/x',
    'https://:pw@heartbeat.example.test/x',
  ])('refuses %s', async (url) => {
    const { all, post } = deps({ url });
    expect(await sendUsageReport(all)).toEqual({ attempted: false, reason: 'url_not_https' });
    expect(post).not.toHaveBeenCalled();
  });

  it.each([undefined, '', 'development', 'test'])(
    'sends nothing when NODE_ENV is %j',
    async (env) => {
      const { all, post } = deps({ nodeEnv: env });
      expect(await sendUsageReport(all)).toEqual({ attempted: false, reason: 'not_production' });
      expect(post).not.toHaveBeenCalled();
    },
  );

  it.each<LicenseStatus['state']>(['trial', 'unregistered', 'invalid', 'expired'])(
    'sends nothing in state %s',
    async (state) => {
      const status: LicenseStatus = state === 'expired' ? { state, claims } : { state };
      const { all, post, countAccounts } = deps({ status });
      expect(await sendUsageReport(all)).toEqual({ attempted: false, reason: 'key_state' });
      expect(post).not.toHaveBeenCalled();
      expect(countAccounts).not.toHaveBeenCalled();
    },
  );

  it('sends nothing for a valid state with no claims', async () => {
    const { all, post } = deps({ status: { state: 'valid' } });
    expect(await sendUsageReport(all)).toEqual({ attempted: false, reason: 'key_state' });
    expect(post).not.toHaveBeenCalled();
  });

  it('sends nothing for an offline key, in valid and in grace', async () => {
    const offline = { ...claims, offline: true };
    for (const status of [
      { state: 'valid', claims: offline },
      { state: 'grace', claims: offline, graceEndsAt: 9 },
    ] as LicenseStatus[]) {
      const { all, post, countAccounts } = deps({ status });
      expect(await sendUsageReport(all)).toEqual({ attempted: false, reason: 'offline_key' });
      expect(post).not.toHaveBeenCalled();
      expect(countAccounts).not.toHaveBeenCalled();
    }
  });

  it.each([
    { total: -1, approved: 0, active_30d: 0 },
    { total: 1.5, approved: 0, active_30d: 0 },
    { total: Number.NaN, approved: 0, active_30d: 0 },
    { total: 1, approved: '1' as unknown as number, active_30d: 0 },
  ])('sends nothing when the counts are not integers: %j', async (counts) => {
    const { all, post } = deps({ countAccounts: () => Promise.resolve(counts) });
    expect(await sendUsageReport(all)).toEqual({ attempted: false, reason: 'bad_counts' });
    expect(post).not.toHaveBeenCalled();
  });
});

describe('sendUsageReport: failures never throw', () => {
  it('reports the status of a refusal and does not retry', async () => {
    const { all, post } = deps({ post: vi.fn(() => Promise.resolve({ status: 503 })) });
    expect(await sendUsageReport(all)).toEqual({
      attempted: true,
      outcome: 'http_error',
      httpStatus: 503,
    });
    expect(all.post).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
  });

  it('treats a redirect status as an error outcome', async () => {
    const { all } = deps({ post: vi.fn(() => Promise.resolve({ status: 302 })) });
    expect(await sendUsageReport(all)).toMatchObject({ outcome: 'http_error', httpStatus: 302 });
  });

  it('maps a timeout and a network error', async () => {
    const timeout = Object.assign(new Error('t'), { code: 'ETIMEDOUT' });
    const a = deps({ post: vi.fn(() => Promise.reject(timeout)) });
    expect(await sendUsageReport(a.all)).toEqual({ attempted: true, outcome: 'timeout' });
    const b = deps({ post: vi.fn(() => Promise.reject(new Error('ECONNRESET'))) });
    expect(await sendUsageReport(b.all)).toEqual({ attempted: true, outcome: 'network_error' });
  });

  it('answers count_error, not a network error, when the counts reader fails (#1087 L1)', async () => {
    const { all, post } = deps({ countAccounts: () => Promise.reject(new Error('db down')) });
    expect(await sendUsageReport(all)).toEqual({ attempted: false, reason: 'count_error' });
    expect(post).not.toHaveBeenCalled();
  });

  it('logs only the Postgres error code for a failed counts read, never its message', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const err = Object.assign(new Error('permission denied for function count_accounts'), {
      code: '42501',
    });
    const { all } = deps({
      countAccounts: () => Promise.reject(err),
      logger: logger as unknown as UsageReportDeps['logger'],
    });
    await sendUsageReport(all);
    const logged = JSON.stringify(logger.warn.mock.calls);
    expect(logged).toContain('42501');
    expect(logged).not.toContain('permission denied');
    expect(logged).not.toContain('count_accounts');
  });

  it('logs the host and the outcome, never the URL, the body or the key', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const { all } = deps({
      url: `${URL_OK}?token=secret-token`,
      logger: logger as unknown as UsageReportDeps['logger'],
    });
    await sendUsageReport(all);
    const logged = JSON.stringify([...logger.info.mock.calls, ...logger.warn.mock.calls]);
    expect(logged).toContain('heartbeat.example.test');
    for (const secret of ['secret-token', 'key-1', '3f6c1d0e', 'Example Org']) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe('buildUsageReport', () => {
  it('sends `unknown` when there is no version and refuses an invalid date', () => {
    const input = {
      keyId: 'k',
      instanceId: 'i',
      firstStartedAt: new Date(NOW),
      version: undefined,
      counts: { total: 1, approved: 1, active_30d: 1 },
      nowMs: NOW,
    };
    expect(buildUsageReport(input)?.version).toBe('unknown');
    expect(buildUsageReport({ ...input, firstStartedAt: new Date('x') })).toBeUndefined();
    expect(buildUsageReport({ ...input, nowMs: Number.NaN })).toBeUndefined();
  });

  it('sends a first_started_at in the future as stored', () => {
    const future = new Date(NOW + 864e5);
    const report = buildUsageReport({
      keyId: 'k',
      instanceId: 'i',
      firstStartedAt: future,
      version: '1',
      counts: { total: 0, approved: 0, active_30d: 0 },
      nowMs: NOW,
    });
    expect(report?.first_started_at).toBe(future.toISOString());
  });
});

/** A fake `https.request`: records the call; the test drives the response or the error. */
function fakeTransport() {
  const req = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() });
  const transport = vi.fn(() => req) as unknown as typeof https.request;
  return { req, transport };
}

describe('postJsonOverHttps', () => {
  it('posts JSON, resolves with the status only and destroys the response unread', async () => {
    const { req, transport } = fakeTransport();
    const post = postJsonOverHttps(transport);
    const pending = post(new URL(URL_OK), '{"a":1}', 1000);
    const res = Object.assign(new EventEmitter(), { statusCode: 307, destroy: vi.fn() });
    res.on('data', () => {
      throw new Error('the body must not be read');
    });
    req.emit('response', res);
    await expect(pending).resolves.toEqual({ status: 307 });
    expect(res.destroy).toHaveBeenCalledTimes(1);
    expect(req.end).toHaveBeenCalledWith('{"a":1}');
    const calls = (transport as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      URL,
      { method: string; headers: Record<string, unknown> },
    ];
    expect(calls[0].href).toBe(URL_OK);
    expect(calls[1].method).toBe('POST');
    expect(calls[1].headers['content-type']).toBe('application/json');
    expect(calls[1].headers['content-length']).toBe(7);
  });

  it('rejects with ETIMEDOUT and destroys the request when the receiver is slow', async () => {
    vi.useFakeTimers();
    const { req, transport } = fakeTransport();
    const pending = postJsonOverHttps(transport)(new URL(URL_OK), '{}', 10_000);
    const settled = expect(pending).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;
    expect(req.destroy).toHaveBeenCalledTimes(1);
  });

  it('rejects on a network error and ignores a later timeout', async () => {
    vi.useFakeTimers();
    const { req, transport } = fakeTransport();
    const pending = postJsonOverHttps(transport)(new URL(URL_OK), '{}', 10_000);
    const settled = expect(pending).rejects.toThrow('ECONNRESET');
    req.emit('error', new Error('ECONNRESET'));
    await settled;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(req.destroy).not.toHaveBeenCalled();
  });
});
