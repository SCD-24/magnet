import type { Client } from '@connectrpc/connect';
import type { Agents } from '@magnet/guard-proto';
import type { ServerResponse } from 'node:http';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { isEnvironmentKeySet, readLicense } from './license-status.js';
import { sendMe } from './me.js';

const DAY_MS = 86_400_000;
const NOW = Date.parse('2026-12-01T00:00:00Z');
const INSTANCE_ID = '3f6c1d0e-8a52-4b1f-9c57-0d2b7a4e9f10';

/**
 * A pool whose instance query answers the row (or throws, or answers no row), and whose
 * connections answer the stored-key transaction: `stored` is the saved key, or none.
 */
function poolWith(
  first: Date | 'none' | Error,
  stored?: string,
): pg.Pool & { query: ReturnType<typeof vi.fn>; statements: string[] } {
  const statements: string[] = [];
  const query = vi.fn(() => {
    if (first instanceof Error) return Promise.reject(first);
    const rows = first === 'none' ? [] : [{ instance_id: INSTANCE_ID, first_started_at: first }];
    return Promise.resolve({ rows });
  });
  const client = {
    query: vi.fn((sql: string) => {
      statements.push(sql);
      const rows = sql.startsWith('SELECT license_key') && stored ? [{ license_key: stored }] : [];
      return Promise.resolve({ rows });
    }),
    release: vi.fn(),
  };
  const connect = vi.fn(() => Promise.resolve(client));
  return { query, connect, statements } as unknown as pg.Pool & {
    query: ReturnType<typeof vi.fn>;
    statements: string[];
  };
}

const startedDaysAgo = (days: number): Date => new Date(NOW - days * DAY_MS);

describe('readLicense: administrator', () => {
  it('is trial with the end date and the instance id when no key is set', async () => {
    const license = await readLicense({ pool: poolWith(startedDaysAgo(10)), now: () => NOW }, true);
    expect(license).toEqual({
      state: 'trial',
      trialEndsAt: new Date(NOW + 20 * DAY_MS).toISOString(),
      instanceId: INSTANCE_ID,
      keySource: 'none',
    });
  });

  it('is unregistered from day 30, and an empty key counts as no key', async () => {
    const license = await readLicense(
      { pool: poolWith(startedDaysAgo(30)), licenseKey: '  \n', now: () => NOW },
      true,
    );
    expect(license).toEqual({
      state: 'unregistered',
      instanceId: INSTANCE_ID,
      keySource: 'none',
    });
  });

  it('is invalid for a key that does not verify, also during the trial, and never echoes it', async () => {
    const key = 'not-a-license-key-SECRET';
    const license = await readLicense(
      { pool: poolWith(startedDaysAgo(1)), licenseKey: key, now: () => NOW },
      true,
    );
    expect(license).toEqual({
      state: 'invalid',
      instanceId: INSTANCE_ID,
      keySource: 'environment',
    });
    expect(JSON.stringify(license)).not.toContain('SECRET');
  });

  it('reads the clock when no test clock is given', async () => {
    const license = await readLicense({ pool: poolWith(new Date()) }, true);
    expect(license).toMatchObject({ state: 'trial' });
  });
});

const SAVED_KEY = 'saved-key-SECRET';
const OK_CLAIMS = {
  keyId: 'key-001',
  holder: 'Acme Ltd',
  tier: 'paid' as const,
  maxAccounts: 50,
  issuedAt: NOW / 1000 - 86_400,
  expiresAt: NOW / 1000 + 86_400 * 100,
  offline: false,
};
/** A verifier that accepts one key; the real one has no public key to check against in tests. */
const fakeVerifier = (raw: unknown) =>
  Promise.resolve(
    raw === SAVED_KEY || raw === 'env-key-SECRET'
      ? ({ ok: true, claims: OK_CLAIMS } as const)
      : ({ ok: false, reason: 'signature' } as const),
  );

describe('readLicense: key source', () => {
  it('reads the key saved in Settings when the environment has none, and says so', async () => {
    const pool = poolWith(startedDaysAgo(40), SAVED_KEY);
    const license = await readLicense(
      { pool, licenseVerifier: fakeVerifier, now: () => NOW },
      true,
    );
    expect(license).toMatchObject({ state: 'valid', holder: 'Acme Ltd', keySource: 'settings' });
    expect(JSON.stringify(license)).not.toContain('SECRET');
    expect(pool.statements[1]).toBe('SET LOCAL ROLE platform_api_license');
  });

  it('uses only the environment key when it is set, and never reads the stored one', async () => {
    const pool = poolWith(startedDaysAgo(40), SAVED_KEY);
    const license = await readLicense(
      { pool, licenseKey: 'env-key-SECRET', licenseVerifier: fakeVerifier, now: () => NOW },
      true,
    );
    expect(license).toMatchObject({ state: 'valid', keySource: 'environment' });
    expect(pool.statements).toEqual([]);
  });

  it('an invalid environment key is not replaced by a valid stored one', async () => {
    const pool = poolWith(startedDaysAgo(40), SAVED_KEY);
    const license = await readLicense(
      { pool, licenseKey: 'bad', licenseVerifier: fakeVerifier, now: () => NOW },
      true,
    );
    expect(license).toMatchObject({ state: 'invalid', keySource: 'environment' });
  });

  it.each([
    ['unset', undefined, false],
    ['empty', '', false],
    ['only whitespace', ' \n\t', false],
    ['a key', 'a.b.c', true],
  ])('environment key counts as set: %s', (_label, value, set) => {
    expect(isEnvironmentKeySet(value)).toBe(set);
  });

  it('leaves license out when the stored key cannot be read', async () => {
    const pool = poolWith(startedDaysAgo(1));
    (pool as unknown as { connect: () => Promise<never> }).connect = () =>
      Promise.reject(new Error('role missing'));
    expect(await readLicense({ pool, now: () => NOW }, true)).toBeUndefined();
  });
});

describe('readLicense: everyone else', () => {
  it.each([
    ['trial', startedDaysAgo(1), undefined],
    ['unregistered', startedDaysAgo(90), undefined],
    ['invalid', startedDaysAgo(1), 'junk'],
  ])('gets the state only (%s)', async (state, started, licenseKey) => {
    const license = await readLicense(
      { pool: poolWith(started), licenseKey, now: () => NOW },
      false,
    );
    expect(license).toEqual({ state });
    expect(JSON.stringify(license)).not.toContain(INSTANCE_ID);
  });
});

describe('readLicense: failures', () => {
  it.each([
    ['a failed query', new Error('connection refused')],
    ['a missing row', 'none' as const],
  ])('answers undefined on %s, logs once and never throws', async (_label, outcome) => {
    const warn = vi.fn();
    const logger = { warn } as unknown as NonNullable<Parameters<typeof readLicense>[0]['logger']>;
    expect(await readLicense({ pool: poolWith(outcome), logger }, true)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('licenseKey');
  });
});

/** GET /v1/me body for a caller. */
async function meBody(
  pool: pg.Pool,
  isAdmin: boolean,
  licenseKey?: string,
): Promise<Record<string, unknown>> {
  const end = vi.fn();
  const res = { writeHead: vi.fn(), end } as unknown as ServerResponse;
  const deps = { pool, agents: {} as Client<typeof Agents>, licenseKey, now: () => NOW };
  await sendMe(deps, { userId: 'u1', username: 'alice', defaultAgentId: 'a1', isAdmin }, res);
  return JSON.parse(end.mock.calls[0]?.[0] as string) as Record<string, unknown>;
}

describe('GET /v1/me license', () => {
  it('gives an administrator the details and everyone else the state only', async () => {
    const admin = await meBody(poolWith(startedDaysAgo(5)), true);
    expect(admin.license).toMatchObject({ state: 'trial', instanceId: INSTANCE_ID });
    const member = await meBody(poolWith(startedDaysAgo(5)), false);
    expect(member.license).toEqual({ state: 'trial' });
  });

  it('leaves license out when the instance row cannot be read, and the rest still answers', async () => {
    const body = await meBody(poolWith(new Error('down')), true);
    expect(body).not.toHaveProperty('license');
    expect(body).toMatchObject({ userId: 'u1', isAdmin: true });
  });
});
