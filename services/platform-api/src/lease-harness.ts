import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { LEASE_JWS_TYP } from '@magnet/service-kit';
import type { VerifyLeaseOptions } from '@magnet/service-kit';
import type pg from 'pg';
import { vi } from 'vitest';

export const KEY = `mlk_${'A'.repeat(43)}`;
export const KEY_ID = createHash('sha256').update(KEY).digest('base64url').slice(0, 16);
export const OTHER_KEY = `mlk_${'B'.repeat(43)}`;
export const OTHER_KEY_ID = createHash('sha256').update(OTHER_KEY).digest('base64url').slice(0, 16);
export const INSTANCE_ID = '3f6c1d0e-8a52-4b1f-9c57-0d2b7a4e9f10';
export const OTHER_INSTANCE_ID = '0f9e8d7c-6b5a-4c3d-8e2f-1a0b9c8d7e6f';
export const KID = 'test-kid-1';
export const NOW = Date.parse('2026-12-01T00:00:00Z');
export const NOW_S = NOW / 1000;
export const DAY_S = 86_400;

const pair = generateKeyPairSync('ed25519');
const attacker = generateKeyPairSync('ed25519');

export const PUBLIC_KEYS: NonNullable<VerifyLeaseOptions['publicKeys']> = new Map([
  [KID, pair.publicKey.export({ format: 'jwk' }) as Record<string, string>],
]);

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');

export function signToken(
  payload: unknown,
  header: Record<string, unknown> = {},
  privateKey: KeyObject = pair.privateKey,
): string {
  const input = `${b64({ alg: 'EdDSA', typ: LEASE_JWS_TYP, kid: KID, ...header })}.${b64(payload)}`;
  return `${input}.${sign(null, Buffer.from(input), privateKey).toString('base64url')}`;
}

export const signByAttacker = (payload: unknown): string =>
  signToken(payload, {}, attacker.privateKey);

export function activePayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: 'active',
    lease: {
      key_id: KEY_ID,
      instance_id: INSTANCE_ID,
      tier: 'free',
      max_accounts: 3,
      issued_at: NOW_S,
      expires_at: NOW_S + 7 * DAY_S,
      server_time: NOW_S,
      ...over,
    },
  };
}

export function revokedPayload(reason: string, keyId = KEY_ID): Record<string, unknown> {
  return {
    status: 'revoked',
    reason,
    key_id: keyId,
    instance_id: INSTANCE_ID,
    issued_at: NOW_S,
    server_time: NOW_S,
  };
}

export interface FakeLeaseRow {
  status: string;
  response_jws: string | null;
  kid: string | null;
  key_id: string | null;
  tier: string | null;
  max_accounts: number | null;
  issued_at: number | null;
  expires_at: number | null;
  last_server_time: Date | null;
  last_attempt_at: Date | null;
  last_success_at: Date | null;
  last_renewal_ok: boolean | null;
  last_error: string | null;
  last_error_key_id: string | null;
}

export interface FakeLicenseState {
  instance: { instance_id: string; first_started_at: Date } | undefined;
  savedKey?: string | undefined;
  lease?: FakeLeaseRow | undefined;
  applied: { cap: number; emails: string[] }[];
  log: string[];
  failOn?: RegExp | undefined;
  claimHeld?: boolean | undefined;
}

export function activeRow(token: string, over: Partial<FakeLeaseRow> = {}): FakeLeaseRow {
  return {
    status: 'active',
    response_jws: token,
    kid: KID,
    key_id: KEY_ID,
    tier: 'free',
    max_accounts: 3,
    issued_at: NOW_S,
    expires_at: NOW_S + 7 * DAY_S,
    last_server_time: new Date(NOW),
    last_attempt_at: new Date(NOW),
    last_success_at: new Date(NOW),
    last_renewal_ok: true,
    last_error: null,
    last_error_key_id: null,
    ...over,
  };
}

const emptyRow = (): FakeLeaseRow => ({
  ...activeRow(''),
  status: 'none',
  response_jws: null,
  kid: null,
  key_id: null,
  tier: null,
  max_accounts: null,
  issued_at: null,
  expires_at: null,
  last_server_time: null,
  last_success_at: null,
});

const seconds = (v: unknown): Date => new Date(Number(v) * 1000);

function upsertLease(state: FakeLicenseState, sql: string, p: unknown[]): void {
  const row = state.lease ?? emptyRow();
  if (sql.includes("VALUES (true, 'active'")) {
    const [token, kid, keyId, tier, max, issued, expires, server, at] = p;
    Object.assign(row, {
      ...{ status: 'active', response_jws: token, kid, key_id: keyId, tier, max_accounts: max },
      ...{ issued_at: issued, expires_at: expires, last_server_time: seconds(server) },
      ...{ last_attempt_at: at, last_success_at: at, last_renewal_ok: true, last_error: null },
      last_error_key_id: null,
    });
  } else if (sql.includes("VALUES (true, 'none'")) {
    const [at, error, keyId] = p;
    Object.assign(row, { last_attempt_at: at, last_renewal_ok: false, last_error: error });
    Object.assign(row, { last_error_key_id: keyId });
  } else {
    const [status, keyId, server, at, reason] = p;
    Object.assign(row, {
      ...{ status, response_jws: null, kid: null, key_id: keyId, tier: null, max_accounts: null },
      ...{ issued_at: null, expires_at: null, last_server_time: seconds(server) },
      ...{ last_attempt_at: at, last_renewal_ok: false, last_error: reason },
      last_error_key_id: keyId,
    });
  }
  state.lease = row;
}

function answer(state: FakeLicenseState, sql: string, p: unknown[] = []): { rows: unknown[] } {
  if (sql.startsWith('SELECT license_key')) {
    return { rows: state.savedKey === undefined ? [] : [{ license_key: state.savedKey }] };
  }
  if (sql.startsWith('SELECT status, response_jws'))
    return { rows: state.lease ? [state.lease] : [] };
  if (sql.startsWith('INSERT INTO runtime.instance_license')) state.savedKey = p[0] as string;
  if (sql.startsWith('INSERT INTO runtime.instance_lease')) upsertLease(state, sql, p);
  if (sql.startsWith('SELECT registry.apply_account_cap')) {
    state.applied.push({ cap: p[0] as number, emails: p[1] as string[] });
  }
  if (sql.includes('pg_try_advisory_lock'))
    return { rows: [{ claimed: state.claimHeld !== true }] };
  return { rows: [] };
}

function failing(state: FakeLicenseState, sql: string): Promise<never> | undefined {
  if (state.failOn?.test(sql) !== true) return undefined;
  return Promise.reject(Object.assign(new Error('terminating connection'), { code: '57P01' }));
}

export function fakeLicensePool(init: Partial<FakeLicenseState> = {}): {
  pool: pg.Pool;
  state: FakeLicenseState;
} {
  const state: FakeLicenseState = {
    instance: { instance_id: INSTANCE_ID, first_started_at: new Date(NOW - DAY_S * 1000) },
    applied: [],
    log: [],
    ...init,
  };
  const client = {
    query: vi.fn((sql: string, params?: unknown[]) => {
      state.log.push(sql);
      return failing(state, sql) ?? Promise.resolve(answer(state, sql, params));
    }),
    release: vi.fn(),
  };
  const query = vi.fn((sql: string) => {
    state.log.push(sql);
    return failing(state, sql) ?? Promise.resolve({ rows: state.instance ? [state.instance] : [] });
  });
  const pool = { query, connect: vi.fn(() => Promise.resolve(client)) } as unknown as pg.Pool;
  return { pool, state };
}
