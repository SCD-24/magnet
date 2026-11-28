import type { Client } from '@connectrpc/connect';
import type { Agents } from '@magnet/guard-proto';
import type { ServerResponse } from 'node:http';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { isEnvironmentKeySet, readLicense } from './license-status.js';
import type { LicenseDeps } from './license-status.js';
import { sendMe } from './me.js';
import {
  INSTANCE_ID,
  KEY,
  KEY_ID,
  NOW,
  OTHER_KEY,
  OTHER_KEY_ID,
  NOW_S,
  PUBLIC_KEYS,
  activePayload,
  activeRow,
  fakeLicensePool,
  signToken,
} from './lease-harness.js';
import type { FakeLicenseState } from './lease-harness.js';

const URL_OK = 'https://license.example.test';
const held = signToken(activePayload({ max_accounts: 3 }));

/** readLicense over a fake pool. */
function read(init: Partial<FakeLicenseState>, isAdmin: boolean, over: Partial<LicenseDeps> = {}) {
  const { pool, state } = fakeLicensePool(init);
  const deps: LicenseDeps = {
    ...{ pool, licenseKey: KEY, licenseServerUrl: URL_OK, now: () => NOW },
    ...{ licensePublicKeys: PUBLIC_KEYS, ...over },
  };
  return { license: readLicense(deps, isAdmin), state };
}

describe('readLicense: administrator', () => {
  it('reports an active lease with the verified cap and the renewal bookkeeping', async () => {
    const { license } = read({ lease: activeRow(held) }, true);
    expect(await license).toEqual({
      state: 'active',
      tier: 'free',
      maxAccounts: 3,
      keyId: KEY_ID,
      leaseKeyId: KEY_ID,
      expiresAt: new Date((NOW_S + 7 * 86_400) * 1000).toISOString(),
      lastRenewalOk: true,
      lastAttemptAt: new Date(NOW).toISOString(),
      lastSuccessAt: new Date(NOW).toISOString(),
      licenseServerUrl: URL_OK,
      instanceId: INSTANCE_ID,
      keySource: 'environment',
    });
  });

  it('is unregistered with cap 1 and null bookkeeping before any request', async () => {
    const { license } = read({}, true);
    expect(await license).toMatchObject({
      ...{ state: 'unregistered', maxAccounts: 1, lastRenewalOk: null },
      ...{ lastAttemptAt: null, lastSuccessAt: null, licenseServerUrl: URL_OK },
    });
  });

  it('is unregistered with licenseServerUrl null when no URL is set, even with a valid lease', async () => {
    const { license } = read({ lease: activeRow(held) }, true, { licenseServerUrl: undefined });
    expect(await license).toMatchObject({
      state: 'unregistered',
      maxAccounts: 1,
      licenseServerUrl: null,
    });
  });

  it('reports the cap from the token, never from the max_accounts column', async () => {
    const { license } = read({ lease: activeRow(held, { max_accounts: 99 }) }, true);
    expect(await license).toMatchObject({ state: 'active', maxAccounts: 3 });
  });

  it('is expired with cap 1 once the lease is past expires_at', async () => {
    const { license } = read({ lease: activeRow(held) }, true, { now: () => NOW + 8 * 86_400_000 });
    expect(await license).toMatchObject({ state: 'expired', maxAccounts: 1, tier: 'free' });
  });

  it('is invalid clock_rollback when the clock is behind the last server time', async () => {
    const lease = activeRow(held, { last_server_time: new Date(NOW + 600_000) });
    expect(await read({ lease }, true).license).toMatchObject({
      ...{ state: 'invalid', reason: 'clock_rollback', maxAccounts: 1 },
    });
  });

  it.each(['unknown_key', 'bound_elsewhere'])(
    'is invalid %s when no lease is held',
    async (reason) => {
      const lease = {
        ...{ ...activeRow(''), status: 'invalid', response_jws: null },
        ...{ last_error: reason, last_error_key_id: KEY_ID },
      };
      expect(await read({ lease }, true).license).toMatchObject({ state: 'invalid', reason });
    },
  );

  it('stays active when a held lease got an unknown_key answer, and shows the reason', async () => {
    const lease = activeRow(held, {
      ...{ last_renewal_ok: false, last_error: 'unknown_key', last_error_key_id: KEY_ID },
    });
    expect(await read({ lease }, true).license).toMatchObject({
      state: 'active',
      reason: 'unknown_key',
      lastRenewalOk: false,
    });
  });

  it('after a key change shows the earlier lease that still counts and the new key rejection', async () => {
    const lease = activeRow(held, {
      ...{ last_renewal_ok: false, last_error: 'bound_elsewhere', last_error_key_id: OTHER_KEY_ID },
    });
    expect(await read({ lease }, true, { licenseKey: OTHER_KEY }).license).toMatchObject({
      ...{ state: 'active', reason: 'bound_elsewhere', maxAccounts: 3, lastRenewalOk: false },
      ...{ keyId: OTHER_KEY_ID, leaseKeyId: KEY_ID },
    });
    // A rejection recorded for another key is not this key's.
    const network = activeRow(held, { last_error: 'unknown_key', last_error_key_id: KEY_ID });
    const value = await read({ lease: network }, true, { licenseKey: OTHER_KEY }).license;
    expect(value).toMatchObject({ state: 'active', keyId: OTHER_KEY_ID });
    expect(value).not.toHaveProperty('reason');
  });

  it('after a change to a mistyped key shows the earlier lease with reason malformed_key', async () => {
    const value = await read({ lease: activeRow(held) }, true, { licenseKey: 'mlx_typo' }).license;
    expect(value).toMatchObject({
      ...{ state: 'active', reason: 'malformed_key', maxAccounts: 3, leaseKeyId: KEY_ID },
      // No request can be made with it, so the last success is not reported as a renewal.
      lastRenewalOk: null,
    });
    expect(value).not.toHaveProperty('keyId');
  });

  it('after the key is removed shows the earlier lease without keyId and lastRenewalOk null', async () => {
    const value = await read({ lease: activeRow(held) }, true, { licenseKey: undefined }).license;
    expect(value).toMatchObject({
      ...{ state: 'active', leaseKeyId: KEY_ID, keySource: 'none', lastRenewalOk: null },
    });
    expect(value).not.toHaveProperty('keyId');
  });

  it('is revoked after a revoked answer for this key, and not for another key', async () => {
    const lease = { ...activeRow(''), status: 'revoked', response_jws: null };
    expect(await read({ lease }, true).license).toMatchObject({ state: 'revoked', maxAccounts: 1 });
    const other = { ...lease, key_id: 'someOtherKeyId00' };
    expect(await read({ lease: other }, true).license).toMatchObject({ state: 'unregistered' });
  });

  it('is invalid malformed_key for a key without the mlk_ prefix, never echoing it', async () => {
    const { license } = read({}, true, { licenseKey: 'not-a-license-key-SECRET' });
    const value = await license;
    expect(value).toMatchObject({
      state: 'invalid',
      reason: 'malformed_key',
      keySource: 'environment',
    });
    expect(JSON.stringify(value)).not.toContain('SECRET');
  });
});

describe('readLicense: key source', () => {
  it('reads the key saved in Settings when the environment has none, and says so', async () => {
    const { license, state } = read({ savedKey: KEY, lease: activeRow(held) }, true, {
      licenseKey: undefined,
    });
    const value = await license;
    expect(value).toMatchObject({ state: 'active', keySource: 'settings' });
    expect(JSON.stringify(value)).not.toContain(KEY);
    expect(state.log).toContain('SET LOCAL ROLE platform_api_license');
  });

  it('uses only the environment key when it is set, and never reads the stored one', async () => {
    const { license, state } = read({ savedKey: 'mlk_saved', lease: activeRow(held) }, true);
    expect(await license).toMatchObject({ state: 'active', keySource: 'environment' });
    expect(state.log.some((s) => s.startsWith('SELECT license_key'))).toBe(false);
  });

  it('is none with no key anywhere', async () => {
    const { license } = read({}, true, { licenseKey: undefined });
    expect(await license).toMatchObject({ state: 'unregistered', keySource: 'none' });
  });

  it.each([
    ['unset', undefined, false],
    ['empty', '', false],
    ['only whitespace', ' \n\t', false],
    ['a malformed key', 'a.b.c', true],
    ['a key', KEY, true],
  ])('environment key counts as set: %s', (_label, value, set) => {
    expect(isEnvironmentKeySet(value)).toBe(set);
  });
});

describe('readLicense: everyone else', () => {
  it.each([
    ['active', { lease: activeRow(held) }],
    ['unregistered', {}],
  ])('gets the state only (%s)', async (state, init) => {
    const value = await read(init, false).license;
    expect(value).toEqual({ state });
  });
});

describe('readLicense: failures', () => {
  it.each([
    ['a failed instance query', { failOn: /runtime\.instance$/ }],
    ['a missing instance row', { instance: undefined }],
    ['a lease row that cannot be read', { failOn: /instance_lease/ }],
  ])('answers undefined on %s, logs once and never throws', async (_label, init) => {
    const warn = vi.fn();
    const logger = { warn } as unknown as NonNullable<LicenseDeps['logger']>;
    expect(await read(init, true, { logger }).license).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(KEY);
  });
});

/** GET /v1/me body for a caller. */
async function meBody(pool: pg.Pool, isAdmin: boolean): Promise<Record<string, unknown>> {
  const end = vi.fn();
  const res = { writeHead: vi.fn(), end } as unknown as ServerResponse;
  const deps = {
    ...{ pool, agents: {} as Client<typeof Agents>, licenseKey: KEY, licenseServerUrl: URL_OK },
    ...{ now: () => NOW, licensePublicKeys: PUBLIC_KEYS },
  };
  await sendMe(deps, { userId: 'u1', username: 'alice', defaultAgentId: 'a1', isAdmin }, res);
  return JSON.parse(end.mock.calls[0]?.[0] as string) as Record<string, unknown>;
}

describe('GET /v1/me license', () => {
  it('gives an administrator the details and everyone else the state only', async () => {
    const admin = await meBody(fakeLicensePool({ lease: activeRow(held) }).pool, true);
    expect(admin.license).toMatchObject({
      state: 'active',
      maxAccounts: 3,
      instanceId: INSTANCE_ID,
    });
    const member = await meBody(fakeLicensePool({ lease: activeRow(held) }).pool, false);
    expect(member.license).toEqual({ state: 'active' });
  });

  it('leaves license out when the instance row cannot be read, and the rest still answers', async () => {
    const body = await meBody(fakeLicensePool({ instance: undefined }).pool, true);
    expect(body).not.toHaveProperty('license');
    expect(body).toMatchObject({ userId: 'u1', isAdmin: true });
  });
});
