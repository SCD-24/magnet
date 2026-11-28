/**
 * lease-store.ts over a real Postgres (migrations 0246, 0249, 0250, 0251): the lease row written and read
 * as platform_api_license, the key guard, the renewal claim and apply_account_cap's grant.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so grants apply); skipped
 * cleanly without it.
 */
import { createPool, migrate } from '@magnet/db';
import { computeKeyId } from '@magnet/service-kit';
import type { LeaseClaims } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { saveLicenseKey } from './license-status.js';
import { applyAccountCap, readLeaseState, withRenewalClaim, writeLease } from './lease-store.js';

const databaseUrl = process.env.DATABASE_URL;
const ROLE = 'platform_api_lease_store_test';
const ADMIN_ID = '01HZ0000000000000000000009';
const KEY = `mlk_${'D'.repeat(43)}`;
const KEY_ID = computeKeyId(KEY);
const NOW_MS = Date.parse('2026-12-01T00:00:00Z');
const NOW_S = NOW_MS / 1000;
const WEEK_S = 7 * 86_400;
// Like the service login: member of the license role and the read role, neither inherited.
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}') THEN
    CREATE ROLE ${ROLE} NOLOGIN IN ROLE platform_api_license, platform_api_reader;
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;
const lease: LeaseClaims = {
  keyId: KEY_ID,
  instanceId: '3f6c1d0e-8a52-4b1f-9c57-0d2b7a4e9f10',
  tier: 'free',
  maxAccounts: 3,
  issuedAt: NOW_S,
  expiresAt: NOW_S + WEEK_S,
  serverTime: NOW_S,
};
const env = { keyId: KEY_ID, fromEnvironment: true };

describe.skipIf(databaseUrl === undefined)('lease store (requires DATABASE_URL)', () => {
  let admin: pg.Pool;
  let api: pg.Pool;

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    await admin.query(CREATE_ROLE_SQL);
    api = createPool(databaseUrl ?? '');
    api.on('connect', (c) => void c.query(`SET ROLE ${ROLE}`));
  });
  afterEach(async () => {
    await admin.query('DELETE FROM runtime.instance_lease');
    await admin.query('DELETE FROM runtime.instance_license');
  });
  afterAll(async () => {
    await api.end();
    await admin.end();
  });

  /** Write through a checked-out client, as the loop does. */
  async function write(change: Parameters<typeof writeLease>[2], guard = env) {
    const c = await api.connect();
    try {
      return await writeLease(c, guard, change);
    } finally {
      c.release();
    }
  }

  it('stores an active lease: the token, the display columns and the bookkeeping', async () => {
    const token = 'header.payload.signature';
    expect(await write({ kind: 'active', token, kid: 'kid-1', lease, nowMs: NOW_MS })).toBe(
      'written',
    );
    const { row } = await readLeaseState(api, false);
    expect(row).toEqual({
      ...{ status: 'active', responseJws: token, keyId: KEY_ID },
      ...{ lastServerTime: new Date(NOW_MS), lastAttemptAt: new Date(NOW_MS) },
      ...{ lastSuccessAt: new Date(NOW_MS), lastRenewalOk: true, lastError: null },
      lastErrorKeyId: null,
    });
    const { rows } = await admin.query<{ max_accounts: number; expires_at: Date; kid: string }>(
      'SELECT max_accounts, expires_at, kid FROM runtime.instance_lease',
    );
    expect(rows[0]).toEqual({
      max_accounts: 3,
      expires_at: new Date((NOW_S + WEEK_S) * 1000),
      kid: 'kid-1',
    });
  });

  it('a failure keeps the lease and records the error for the key asked with; with no row it creates status none', async () => {
    const failed = { kind: 'failed' as const, error: 'network', keyId: KEY_ID, nowMs: NOW_MS };
    expect(await write(failed)).toBe('written');
    expect((await readLeaseState(api, false)).row).toMatchObject({
      ...{ status: 'none', responseJws: null, lastRenewalOk: false, lastError: 'network' },
    });
    await write({ kind: 'active', token: 'a.b.c', kid: 'k', lease, nowMs: NOW_MS });
    const newKey = 'newKeyId00000000';
    await write({ ...failed, error: 'unknown_key', keyId: newKey, nowMs: NOW_MS + 1000 });
    expect((await readLeaseState(api, false)).row).toMatchObject({
      ...{ status: 'active', responseJws: 'a.b.c', lastSuccessAt: new Date(NOW_MS) },
      ...{ lastAttemptAt: new Date(NOW_MS + 1000), lastRenewalOk: false, lastError: 'unknown_key' },
      ...{ keyId: KEY_ID, lastErrorKeyId: newKey },
    });
    await write({ kind: 'active', token: 'a.b.c', kid: 'k', lease, nowMs: NOW_MS + 2000 });
    expect((await readLeaseState(api, false)).row).toMatchObject({ lastErrorKeyId: null });
  });

  it('a revocation clears the token and every decoded column in place (no DELETE)', async () => {
    await write({ kind: 'active', token: 'a.b.c', kid: 'k', lease, nowMs: NOW_MS });
    const change = {
      ...{ kind: 'cleared' as const, status: 'revoked' as const, reason: 'revoked' as const },
      ...{ keyId: KEY_ID, serverTime: NOW_S, nowMs: NOW_MS },
    };
    expect(await write(change)).toBe('written');
    const { rows } = await admin.query(
      'SELECT status, response_jws, kid, tier, max_accounts, issued_at, expires_at, key_id, last_error, last_error_key_id FROM runtime.instance_lease',
    );
    expect(rows).toEqual([
      {
        ...{ status: 'revoked', response_jws: null, kid: null, tier: null, max_accounts: null },
        ...{ issued_at: null, expires_at: null, key_id: KEY_ID, last_error: 'revoked' },
        last_error_key_id: KEY_ID,
      },
    ]);
  });

  it('drops a write for a saved key that was replaced, and writes for the current one', async () => {
    await saveLicenseKey(api, `mlk_${'E'.repeat(43)}`, ADMIN_ID);
    const guard = { keyId: KEY_ID, fromEnvironment: false };
    const change = { kind: 'active' as const, token: 'a.b.c', kid: 'k', lease, nowMs: NOW_MS };
    expect(await write(change, guard)).toBe('key_changed');
    expect((await readLeaseState(api, true)).row).toBeUndefined();
    await saveLicenseKey(api, KEY, ADMIN_ID);
    expect(await write(change, guard)).toBe('written');
    const state = await readLeaseState(api, true);
    expect(state.savedKey).toBe(KEY);
    expect(state.row?.status).toBe('active');
  });

  it('lets one holder at a time take the renewal claim, and frees it afterwards', async () => {
    const inner = await withRenewalClaim(api, () =>
      withRenewalClaim(api, () => Promise.resolve(1)),
    );
    expect(inner).toEqual({ claimed: true, result: { claimed: false } });
    expect(await withRenewalClaim(api, () => Promise.resolve(2))).toEqual({
      claimed: true,
      result: 2,
    });
  });

  it('may call registry.apply_account_cap as platform_api_license', async () => {
    // A cap far above any account count changes no approved account.
    await expect(
      applyAccountCap(api, 2_147_483_647, ['admin@example.com']),
    ).resolves.toBeUndefined();
  });
});
