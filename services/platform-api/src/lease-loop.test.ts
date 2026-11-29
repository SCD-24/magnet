import type { Logger } from '@magnet/service-kit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLeaseCapResolver } from './lease-cap.js';
import type { BodyResult, PostForBody } from './lease-client.js';
import { LEASE_BACKOFF_START_MS, LEASE_RENEW_MS, startLeaseLoop } from './lease-loop.js';
import type { LeaseLoop, LeaseLoopOptions } from './lease-loop.js';
import {
  DAY_S,
  INSTANCE_ID,
  KEY,
  NOW,
  NOW_S,
  OTHER_INSTANCE_ID,
  OTHER_KEY,
  OTHER_KEY_ID,
  PUBLIC_KEYS,
  activePayload,
  activeRow,
  fakeLicensePool,
  revokedPayload,
  signByAttacker,
  signToken,
} from './lease-harness.js';
import type { FakeLeaseRow, FakeLicenseState } from './lease-harness.js';

const URL_OK = 'https://license.example.test';
const MINUTE = 60_000;
const APPLY = 'SELECT registry.apply_account_cap($1, $2)';
const held = signToken(activePayload());

type Reply = BodyResult | Error;
/** A 200 answer carrying `token`. */
const raw = (token: string): Reply => ({ status: 200, body: JSON.stringify({ response: token }) });
const ok = (payload: unknown): Reply => raw(signToken(payload));
const networkError = (): Reply => Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });

let loop: LeaseLoop | undefined;
beforeEach(() => vi.useFakeTimers({ now: NOW }));
afterEach(async () => {
  await loop?.stop();
  loop = undefined;
  vi.useRealTimers();
});

/** Start a loop over a fake pool; replies are served in order, then network errors. */
function start(
  init: Partial<FakeLicenseState>,
  replies: Reply[] = [],
  over: Partial<LeaseLoopOptions> = {},
) {
  const { pool, state } = fakeLicensePool(init);
  const post = vi.fn<PostForBody>((_url, body) => {
    state.log.push(`POST ${body}`);
    const reply = replies.shift() ?? networkError();
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
  });
  const logged: unknown[] = [];
  const log = vi.fn((...args: unknown[]) => void logged.push(args));
  const logger = { info: log, warn: log, debug: log, error: log } as unknown as Logger;
  const deps = {
    ...{ pool, licenseKey: KEY, licenseServerUrl: URL_OK, nodeEnv: 'production' },
    ...{ licensePublicKeys: PUBLIC_KEYS, adminEmails: () => ['boss@example.com'] },
    ...over,
  };
  const resolver = createLeaseCapResolver(deps);
  const clearUserCache = vi.fn();
  loop = startLeaseLoop({ ...deps, logger, resolver, clearUserCache, post });
  return { loop, state, post, resolver, clearUserCache, logged };
}

/** Let the queue drain after moving the clock. */
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await loop?.idle();
}

describe('startup', () => {
  it('applies the stored verified cap before the first request', async () => {
    const t = start({ lease: activeRow(held) }, [ok(activePayload())]);
    await t.loop.idle();
    const applyAt = t.state.log.indexOf(APPLY);
    const postAt = t.state.log.findIndex((s) => s.startsWith('POST'));
    expect(applyAt).toBeGreaterThanOrEqual(0);
    expect(applyAt).toBeLessThan(postAt);
    expect(t.state.applied[0]).toEqual({ cap: 3, emails: ['boss@example.com'] });
  });

  it('sends no request and applies cap 1 without a license server URL', async () => {
    const t = start({ lease: activeRow(held) }, [], { licenseServerUrl: undefined });
    await advance(LEASE_RENEW_MS * 2);
    expect(t.post).not.toHaveBeenCalled();
    expect(t.state.applied.map((a) => a.cap)).toEqual([1]);
  });

  it('retries a failed startup apply without a license server URL', async () => {
    const t = start({ failOn: /apply_account_cap/ }, [], { licenseServerUrl: undefined });
    await t.loop.idle();
    expect(t.state.applied).toEqual([]);
    t.state.failOn = undefined;
    await advance(LEASE_BACKOFF_START_MS);
    expect(t.state.applied.map((a) => a.cap)).toEqual([1]);
    await advance(LEASE_RENEW_MS);
    expect(t.state.applied.map((a) => a.cap)).toEqual([1]);
  });

  it('sends no request without a key', async () => {
    const t = start({}, [], { licenseKey: undefined });
    await advance(LEASE_RENEW_MS);
    expect(t.post).not.toHaveBeenCalled();
  });

  it('never applies a cap it could not read', async () => {
    const t = start({ lease: activeRow(held), failOn: /^SELECT status, response_jws/ });
    await advance(LEASE_BACKOFF_START_MS);
    expect(t.state.applied).toEqual([]);
    expect(t.clearUserCache).not.toHaveBeenCalled();
  });
});

describe('schedule', () => {
  it('renews 24 h after an active answer', async () => {
    const t = start({}, [ok(activePayload()), ok(activePayload())]);
    await t.loop.idle();
    expect(t.post).toHaveBeenCalledTimes(1);
    await advance(LEASE_RENEW_MS - 1);
    expect(t.post).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(t.post).toHaveBeenCalledTimes(2);
  });

  it('retries after 5 min, doubling up to 1 h', async () => {
    const t = start({});
    await t.loop.idle();
    const waits = [5, 10, 20, 40, 60, 60];
    for (const [i, minutes] of waits.entries()) {
      await advance(minutes * MINUTE - 1);
      expect(t.post).toHaveBeenCalledTimes(i + 1);
      await advance(1);
      expect(t.post).toHaveBeenCalledTimes(i + 2);
    }
  });

  it('runs at expires_at, and applies cap 1 when the lease is then gone', async () => {
    const soon = signToken(activePayload({ expires_at: NOW_S + 180 }));
    const t = start({ lease: activeRow(soon) });
    await t.loop.idle();
    expect(t.state.applied.map((a) => a.cap)).toEqual([3, 3]);
    await advance(3 * MINUTE - 1);
    expect(t.post).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(t.post).toHaveBeenCalledTimes(2);
    expect(t.state.applied.at(-1)?.cap).toBe(1);
  });

  it('backs off when the database is down across the lease expiry', async () => {
    const soon = signToken(activePayload({ expires_at: NOW_S + 180 }));
    const t = start({ lease: activeRow(soon) });
    await t.loop.idle();
    t.state.failOn = /^SELECT instance_id/;
    const runs = (): number => t.state.log.filter((q) => q.startsWith('SELECT instance_id')).length;
    const before = runs();
    await advance(3 * MINUTE);
    expect(runs() - before).toBe(1);
    // The second failure in a row (the first request failed too) waits 10 min, not 0.
    await advance(2 * LEASE_BACKOFF_START_MS - 1);
    expect(runs() - before).toBe(1);
    await advance(1);
    expect(runs() - before).toBe(2);
  });

  it('stop() cancels the next run', async () => {
    const t = start({}, [ok(activePayload())]);
    await t.loop.idle();
    await t.loop.stop();
    await advance(LEASE_RENEW_MS);
    expect(t.post).toHaveBeenCalledTimes(1);
  });
});

describe('handling an answer', () => {
  it('stores an active lease and applies its cap, then clears the user cache', async () => {
    const t = start({}, [ok(activePayload({ max_accounts: 5 }))]);
    await t.loop.idle();
    expect(t.state.lease).toMatchObject({
      status: 'active',
      max_accounts: 5,
      last_renewal_ok: true,
    });
    expect(t.state.applied.at(-1)?.cap).toBe(5);
    expect(t.clearUserCache).toHaveBeenCalled();
  });

  // infosec #1152 Medium 1: a license server clock ahead of ours must not suspend accounts.
  it('keeps the cap for a fresh active answer whose server_time is 10 minutes ahead', async () => {
    const t = start({}, [ok(activePayload({ max_accounts: 5, server_time: NOW_S + 600 }))]);
    await t.loop.idle();
    expect(t.state.applied.map((a) => a.cap)).toEqual([1, 5]);
    expect(t.state.lease?.last_server_time).toEqual(new Date(NOW));
    await advance(LEASE_RENEW_MS);
    expect(t.state.applied.at(-1)?.cap).toBe(5);
  });

  it('revoked/revoked clears the lease at once and applies cap 1', async () => {
    const t = start({ lease: activeRow(held) }, [ok(revokedPayload('revoked'))]);
    await t.loop.idle();
    expect(t.state.lease).toMatchObject({
      status: 'revoked',
      response_jws: null,
      max_accounts: null,
    });
    expect(t.state.applied.map((a) => a.cap)).toEqual([3, 1]);
  });

  // During a clock rollback the lease does not count (cap 1), but it is still never deleted.
  const rolledBack = { last_server_time: new Date(NOW + DAY_S * 1000) };
  it.each<[string, Partial<FakeLeaseRow>, number]>([
    ['unknown_key', {}, 3],
    ['bound_elsewhere', {}, 3],
    ['unknown_key', rolledBack, 1],
    ['bound_elsewhere', rolledBack, 1],
  ])(
    '%s keeps an unexpired held lease (%o), records the reason and retries',
    async (reason, over, cap) => {
      const t = start({ lease: activeRow(held, over) }, [ok(revokedPayload(reason))]);
      await t.loop.idle();
      expect(t.state.lease).toMatchObject({
        ...{ status: 'active', response_jws: held },
        ...{ last_renewal_ok: false, last_error: reason },
      });
      expect(t.state.applied.map((a) => a.cap)).toEqual([cap, cap]);
      await advance(LEASE_BACKOFF_START_MS);
      expect(t.post).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['unknown_key', 'bound_elsewhere'])(
    '%s with no lease held creates none and records the reason',
    async (reason) => {
      const t = start({}, [ok(revokedPayload(reason))]);
      await t.loop.idle();
      expect(t.state.lease).toMatchObject({
        status: 'invalid',
        response_jws: null,
        last_error: reason,
      });
    },
  );

  const wrongInstance = ok(activePayload({ instance_id: OTHER_INSTANCE_ID }));
  it.each<[string, Reply, string]>([
    ['a network error', networkError(), 'network'],
    ['a timeout', Object.assign(new Error('slow'), { code: 'ETIMEDOUT' }), 'timeout'],
    ['a 4xx', { status: 429, body: '' }, 'http_status'],
    ['a 5xx', { status: 500, body: '' }, 'http_status'],
    ['a bad signature', raw(signByAttacker(activePayload())), 'signature'],
    ['an unknown kid', raw(signToken(activePayload(), { kid: 'x' })), 'unknown_kid'],
    ['mismatched ids', wrongInstance, 'mismatch'],
  ])('%s keeps the lease with last_renewal_ok false', async (_label, reply, error) => {
    const t = start({ lease: activeRow(held) }, [reply]);
    await t.loop.idle();
    expect(t.state.lease).toMatchObject({
      ...{ status: 'active', response_jws: held },
      ...{ last_renewal_ok: false, last_error: error },
    });
    expect(t.state.applied.map((a) => a.cap)).toEqual([3, 3]);
  });

  it('drops an answer for a key replaced during the request and asks again with the new key', async () => {
    const t = start({ savedKey: KEY }, [], { licenseKey: undefined });
    t.post.mockImplementationOnce(() => {
      t.state.savedKey = OTHER_KEY;
      return Promise.resolve(ok(activePayload()) as BodyResult);
    });
    await t.loop.idle();
    await t.loop.idle();
    expect(t.post).toHaveBeenCalledTimes(2);
    expect(JSON.parse(t.post.mock.calls[1]?.[1] as string)).toEqual({
      key: OTHER_KEY,
      instance_id: INSTANCE_ID,
    });
    expect(t.state.lease?.status).not.toBe('active');
  });

  it('sends nothing while another replica holds the renewal claim, and still applies the cap', async () => {
    const t = start({ lease: activeRow(held), claimHeld: true });
    expect(await t.loop.runNow()).toBe('busy');
    expect(t.post).not.toHaveBeenCalled();
    expect(t.state.applied.length).toBeGreaterThan(0);
  });

  it('applies a cap change the resolver sees between runs (another replica, a clock change)', async () => {
    const t = start({ lease: activeRow(held) }, [ok(activePayload())]);
    await t.loop.idle();
    const before = t.state.applied.length;
    t.state.lease = undefined;
    t.resolver.invalidate();
    expect(await t.resolver.cap()).toBe(1);
    await t.loop.idle();
    expect(t.state.applied.slice(before).map((a) => a.cap)).toEqual([1]);
  });

  it('passes the current MAGNET_ADMIN_EMAILS on every apply by default', async () => {
    const saved = process.env.MAGNET_ADMIN_EMAILS;
    process.env.MAGNET_ADMIN_EMAILS = 'A@example.com, b@example.com';
    try {
      const t = start({}, [ok(activePayload())], { adminEmails: undefined });
      await t.loop.idle();
      expect(t.state.applied.at(-1)?.emails).toEqual(['a@example.com', 'b@example.com']);
    } finally {
      if (saved === undefined) delete process.env.MAGNET_ADMIN_EMAILS;
      else process.env.MAGNET_ADMIN_EMAILS = saved;
    }
  });

  it('never logs the key or the token', async () => {
    const token = signToken(activePayload());
    const t = start({}, [{ status: 200, body: JSON.stringify({ response: token }) }]);
    await t.loop.idle();
    const text = JSON.stringify(t.logged);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(token.split('.')[2]);
  });
});

describe('a key change', () => {
  const forNewKey = (over = {}) => activePayload({ key_id: OTHER_KEY_ID, ...over });
  /** A loop whose key is now OTHER_KEY while the stored lease is for KEY. */
  const changed = (replies: Reply[], over: Partial<LeaseLoopOptions> = {}) =>
    start({ lease: activeRow(held) }, replies, { licenseKey: OTHER_KEY, ...over });

  it('replaces the earlier lease on a signed active answer for the new key', async () => {
    const t = changed([ok(forNewKey({ max_accounts: 5 }))]);
    await t.loop.idle();
    expect(JSON.parse(t.post.mock.calls[0]?.[1] as string)).toMatchObject({ key: OTHER_KEY });
    expect(t.state.lease).toMatchObject({ status: 'active', key_id: OTHER_KEY_ID });
    expect(t.state.applied.map((a) => a.cap)).toEqual([3, 5]);
  });

  it('deletes the earlier lease on a signed revoked/revoked answer for the new key', async () => {
    const t = changed([ok(revokedPayload('revoked', OTHER_KEY_ID))]);
    await t.loop.idle();
    expect(t.state.lease).toMatchObject({ status: 'revoked', response_jws: null });
    expect(t.state.applied.map((a) => a.cap)).toEqual([3, 1]);
  });

  it.each<[string, Reply, string]>([
    ['unknown_key', ok(revokedPayload('unknown_key', OTHER_KEY_ID)), 'unknown_key'],
    ['bound_elsewhere', ok(revokedPayload('bound_elsewhere', OTHER_KEY_ID)), 'bound_elsewhere'],
    ['a network error', networkError(), 'network'],
    ['a 5xx', { status: 503, body: '' }, 'http_status'],
    ['a 4xx', { status: 400, body: '' }, 'http_status'],
    ['a bad signature', raw(signByAttacker({})), 'signature'],
    ['an answer for the old key', ok(activePayload({ max_accounts: 9 })), 'mismatch'],
  ])(
    '%s for the new key keeps the earlier lease, records it, suspends nobody',
    async (_l, reply, error) => {
      const t = changed([reply]);
      await t.loop.idle();
      expect(t.state.lease).toMatchObject({
        ...{ status: 'active', response_jws: held, last_renewal_ok: false },
        ...{ last_error: error, last_error_key_id: OTHER_KEY_ID },
      });
      expect(t.state.applied.map((a) => a.cap)).toEqual([3, 3]);
      expect(await t.resolver.cap()).toBe(3);
    },
  );

  it('keeps counting the earlier lease while the request for the new key is in flight', async () => {
    let answer: (r: BodyResult) => void = () => undefined;
    let posted: () => void = () => undefined;
    const inFlight = new Promise<void>((r) => (posted = r));
    const t = changed([]);
    t.post.mockImplementationOnce(() => {
      posted();
      return new Promise<BodyResult>((r) => (answer = r));
    });
    await inFlight;
    t.resolver.invalidate();
    expect(await t.resolver.cap()).toBe(3);
    answer(ok(revokedPayload('unknown_key', OTHER_KEY_ID)) as BodyResult);
    await t.loop.idle();
    expect(t.state.applied.map((a) => a.cap)).toEqual([3, 3]);
  });

  it('a replica that does not hold the claim keeps applying the earlier lease cap', async () => {
    const t = start({ lease: activeRow(held), claimHeld: true }, [], { licenseKey: OTHER_KEY });
    expect(await t.loop.runNow()).toBe('busy');
    expect(t.state.applied.map((a) => a.cap)).toEqual([3, 3, 3]);
  });

  it('a mistyped key sends nothing, keeps the earlier lease, and runs at its expiry', async () => {
    const soon = signToken(activePayload({ expires_at: NOW_S + 180 }));
    const t = start({ lease: activeRow(soon) }, [], { licenseKey: 'mlx_typo' });
    await t.loop.idle();
    expect(t.post).not.toHaveBeenCalled();
    expect(t.state.applied.map((a) => a.cap)).toEqual([3]);
    await advance(3 * MINUTE);
    expect(t.state.applied.at(-1)?.cap).toBe(1);
  });
});
