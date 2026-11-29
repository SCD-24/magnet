import { describe, expect, it, vi } from 'vitest';
import { LEASE_CAP_CACHE_MS, createLeaseCapResolver } from './lease-cap.js';
import {
  DAY_S,
  KEY,
  NOW,
  NOW_S,
  OTHER_INSTANCE_ID,
  PUBLIC_KEYS,
  activePayload,
  activeRow,
  fakeLicensePool,
  signByAttacker,
  signToken,
} from './lease-harness.js';
import type { FakeLicenseState } from './lease-harness.js';

const URL_OK = 'https://license.example.test';

/** A resolver over a fake pool holding `token`, with a movable clock. */
function setup(token: string | null, over: Partial<FakeLicenseState> = {}) {
  const { pool, state } = fakeLicensePool({
    lease: token === null ? undefined : activeRow(token),
    ...over,
  });
  const clock = { now: NOW };
  const resolver = createLeaseCapResolver({
    pool,
    licenseKey: KEY,
    licenseServerUrl: URL_OK,
    now: () => clock.now,
    licensePublicKeys: PUBLIC_KEYS,
  });
  return { resolver, state, clock };
}

const valid = signToken(activePayload({ max_accounts: 7 }));

describe('the verified cap', () => {
  it('is the max_accounts of a valid stored token', async () => {
    expect(await setup(valid).resolver.cap()).toBe(7);
  });

  it.each([
    ['missing', null],
    ['tampered', `${valid.slice(0, -4)}AAAA`],
    ['signed by an untrusted key', signByAttacker(activePayload({ max_accounts: 7 }))],
    ['expired', signToken(activePayload({ max_accounts: 7, expires_at: NOW_S - 1 }))],
    ['for another instance', signToken(activePayload({ instance_id: OTHER_INSTANCE_ID }))],
  ])('is 1 for a %s token', async (_label, token) => {
    expect(await setup(token).resolver.cap()).toBe(1);
  });

  it('is 1 when the clock is more than 5 minutes behind the last server time', async () => {
    const t = setup(valid);
    t.state.lease = activeRow(valid, { last_server_time: new Date(NOW + 301_000) });
    expect(await t.resolver.cap()).toBe(1);
  });

  it('counts a stored token whose server_time is 10 minutes ahead of the local clock', async () => {
    const fast = signToken(activePayload({ max_accounts: 7, server_time: NOW_S + 600 }));
    expect(
      await setup(fast, { lease: activeRow(fast, { last_server_time: null }) }).resolver.cap(),
    ).toBe(7);
    expect(await setup(fast).resolver.cap()).toBe(7);
  });

  it('is 1 without a license server URL, even with a valid token', async () => {
    const { pool } = fakeLicensePool({ lease: activeRow(valid) });
    const resolver = createLeaseCapResolver({ pool, licenseKey: KEY, now: () => NOW });
    expect(await resolver.cap()).toBe(1);
  });

  it('ignores the max_accounts column: editing it with the token unchanged changes nothing', async () => {
    const t = setup(valid);
    t.state.lease = activeRow(valid, { max_accounts: 500 });
    expect(await t.resolver.cap()).toBe(7);
  });

  it('never selects a decoded column', async () => {
    const t = setup(valid);
    await t.resolver.cap();
    expect(t.state.log.join('\n')).not.toMatch(/max_accounts|expires_at|tier/);
  });

  it.each([
    ['a new key', `mlk_${'C'.repeat(43)}`],
    ['a mistyped key', 'mlx_typo'],
    ['no key', undefined],
  ])(
    'keeps the earlier verified lease after a key change to %s, until it expires',
    async (_l, key) => {
      const { pool } = fakeLicensePool({ lease: activeRow(valid) });
      const clock = { now: NOW + DAY_S };
      const resolver = createLeaseCapResolver({
        ...{ pool, licenseKey: key, licenseServerUrl: URL_OK },
        ...{ now: () => clock.now, licensePublicKeys: PUBLIC_KEYS },
      });
      expect(await resolver.cap()).toBe(7);
      clock.now = NOW + 7 * DAY_S * 1000;
      resolver.invalidate();
      expect(await resolver.cap()).toBe(1);
    },
  );
});

describe('the cap cache', () => {
  it('is reused for at most 60 s, then read again', async () => {
    const t = setup(valid);
    expect(await t.resolver.cap()).toBe(7);
    t.state.lease = undefined;
    t.clock.now += LEASE_CAP_CACHE_MS - 1;
    expect(await t.resolver.cap()).toBe(7);
    t.clock.now += 1;
    expect(await t.resolver.cap()).toBe(1);
  });

  it('never outlives the lease expires_at', async () => {
    const soon = signToken(activePayload({ max_accounts: 7, expires_at: NOW_S + 10 }));
    const t = setup(soon);
    expect(await t.resolver.cap()).toBe(7);
    t.clock.now += 10_000;
    expect(await t.resolver.cap()).toBe(1);
  });

  it('is dropped by invalidate (a lease change)', async () => {
    const t = setup(valid);
    expect(await t.resolver.cap()).toBe(7);
    t.state.lease = activeRow(signToken(activePayload({ max_accounts: 9 })));
    t.resolver.invalidate();
    expect(await t.resolver.cap()).toBe(9);
  });

  it('a read started before invalidate is not cached', async () => {
    const t = setup(valid);
    const pending = t.resolver.cap();
    t.resolver.invalidate();
    expect(await pending).toBe(7);
    t.state.lease = undefined;
    expect(await t.resolver.cap()).toBe(1);
  });

  it('tells the observer every freshly read cap', async () => {
    const t = setup(valid);
    const seen = vi.fn();
    t.resolver.onResolved(seen);
    await t.resolver.cap();
    await t.resolver.cap();
    expect(seen.mock.calls).toEqual([[7]]);
  });
});

describe('a database error', () => {
  it('gives 1 for the cap decision, undefined as the verified cap, and is not cached', async () => {
    const t = setup(valid, { failOn: /instance_lease/ });
    expect(await t.resolver.cap()).toBe(1);
    expect(await t.resolver.verifiedCap()).toBeUndefined();
    t.state.failOn = undefined;
    expect(await t.resolver.cap()).toBe(7);
  });
});
