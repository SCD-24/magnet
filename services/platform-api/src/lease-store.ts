import { normalizeLicenseKey } from '@magnet/service-kit';
import type { LeaseClaims, LeaseReason } from '@magnet/service-kit';
import type pg from 'pg';

export type LeaseRowStatus = 'none' | 'active' | 'revoked' | 'invalid';

export interface LeaseRow {
  status: LeaseRowStatus;
  responseJws: string | null;
  keyId: string | null;
  lastServerTime: Date | null;
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  lastRenewalOk: boolean | null;
  lastError: string | null;
  lastErrorKeyId: string | null;
}

export interface LeaseWriteGuard {
  keyId: string;
  fromEnvironment: boolean;
}

export type LeaseChange =
  | { kind: 'active'; token: string; kid: string; lease: LeaseClaims; nowMs: number }
  | {
      kind: 'cleared';
      status: 'revoked' | 'invalid';
      reason: LeaseReason;
      keyId: string;
      serverTime: number;
      nowMs: number;
    }
  | { kind: 'failed'; error: string; keyId: string; nowMs: number };

export type LeaseWriteResult = 'written' | 'key_changed';

const MS_PER_SECOND = 1000;
const LICENSE_ROLE_SQL = 'SET LOCAL ROLE platform_api_license';
const SELECT_KEY_SQL = 'SELECT license_key FROM runtime.instance_license';
const SELECT_KEY_FOR_SHARE_SQL = `${SELECT_KEY_SQL} FOR SHARE`;
const SELECT_ROW_SQL = `SELECT status, response_jws, key_id, last_server_time, last_attempt_at,
  last_success_at, last_renewal_ok, last_error, last_error_key_id FROM runtime.instance_lease`;
const UPSERT_ACTIVE_SQL = `INSERT INTO runtime.instance_lease (singleton, status, response_jws,
    kid, key_id, tier, max_accounts, issued_at, expires_at, last_server_time, last_attempt_at,
    last_success_at, last_renewal_ok, last_error, last_error_key_id)
  VALUES (true, 'active', $1, $2, $3, $4, $5, to_timestamp($6), to_timestamp($7),
    to_timestamp($8), $9, $9, true, NULL, NULL)
  ON CONFLICT (singleton) DO UPDATE SET status = EXCLUDED.status,
    response_jws = EXCLUDED.response_jws, kid = EXCLUDED.kid, key_id = EXCLUDED.key_id,
    tier = EXCLUDED.tier, max_accounts = EXCLUDED.max_accounts, issued_at = EXCLUDED.issued_at,
    expires_at = EXCLUDED.expires_at, last_server_time = EXCLUDED.last_server_time,
    last_attempt_at = EXCLUDED.last_attempt_at, last_success_at = EXCLUDED.last_success_at,
    last_renewal_ok = true, last_error = NULL, last_error_key_id = NULL`;
const UPSERT_CLEARED_SQL = `INSERT INTO runtime.instance_lease (singleton, status, key_id,
    last_server_time, last_attempt_at, last_renewal_ok, last_error, last_error_key_id)
  VALUES (true, $1, $2, to_timestamp($3), $4, false, $5, $2)
  ON CONFLICT (singleton) DO UPDATE SET status = EXCLUDED.status, response_jws = NULL,
    kid = NULL, key_id = EXCLUDED.key_id, tier = NULL, max_accounts = NULL, issued_at = NULL,
    expires_at = NULL, last_server_time = EXCLUDED.last_server_time,
    last_attempt_at = EXCLUDED.last_attempt_at, last_renewal_ok = false,
    last_error = EXCLUDED.last_error, last_error_key_id = EXCLUDED.last_error_key_id`;
const UPSERT_FAILED_SQL = `INSERT INTO runtime.instance_lease (singleton, status, last_attempt_at,
    last_renewal_ok, last_error, last_error_key_id)
  VALUES (true, 'none', $1, false, $2, $3)
  ON CONFLICT (singleton) DO UPDATE SET last_attempt_at = EXCLUDED.last_attempt_at,
    last_renewal_ok = false, last_error = EXCLUDED.last_error,
    last_error_key_id = EXCLUDED.last_error_key_id`;
const APPLY_CAP_SQL = 'SELECT registry.apply_account_cap($1, $2)';
const TRY_CLAIM_SQL =
  "SELECT pg_try_advisory_lock(hashtextextended('runtime.instance_lease', 0)) AS claimed";
const UNCLAIM_SQL = "SELECT pg_advisory_unlock(hashtextextended('runtime.instance_lease', 0))";

type Queryable = Pick<pg.PoolClient, 'query'>;

export async function inLicenseRole<T>(
  client: Queryable,
  fn: (c: Queryable) => Promise<T>,
): Promise<T> {
  await client.query('BEGIN');
  try {
    await client.query(LICENSE_ROLE_SQL);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

export async function asLicenseRole<T>(
  pool: pg.Pool,
  fn: (c: Queryable) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    return await inLicenseRole(client, fn);
  } finally {
    client.release();
  }
}

interface RawRow {
  status: LeaseRowStatus;
  response_jws: string | null;
  key_id: string | null;
  last_server_time: Date | null;
  last_attempt_at: Date | null;
  last_success_at: Date | null;
  last_renewal_ok: boolean | null;
  last_error: string | null;
  last_error_key_id: string | null;
}

function toRow(r: RawRow): LeaseRow {
  return {
    status: r.status,
    responseJws: r.response_jws,
    keyId: r.key_id,
    lastServerTime: r.last_server_time,
    lastAttemptAt: r.last_attempt_at,
    lastSuccessAt: r.last_success_at,
    lastRenewalOk: r.last_renewal_ok,
    lastError: r.last_error,
    lastErrorKeyId: r.last_error_key_id,
  };
}

export async function readLeaseState(
  pool: pg.Pool,
  readSavedKey: boolean,
): Promise<{ savedKey: string | undefined; row: LeaseRow | undefined }> {
  return asLicenseRole(pool, async (c) => {
    const key = readSavedKey
      ? (await c.query<{ license_key: string }>(SELECT_KEY_SQL)).rows[0]?.license_key
      : undefined;
    const raw = (await c.query<RawRow>(SELECT_ROW_SQL)).rows[0];
    return { savedKey: key, row: raw === undefined ? undefined : toRow(raw) };
  });
}

async function keyStillCurrent(c: Queryable, guard: LeaseWriteGuard): Promise<boolean> {
  if (guard.fromEnvironment) return true;
  const { rows } = await c.query<{ license_key: string }>(SELECT_KEY_FOR_SHARE_SQL);
  const saved = normalizeLicenseKey(rows[0]?.license_key);
  return saved.ok && saved.keyId === guard.keyId;
}

export function lastServerTimeToStore(serverTime: number, nowMs: number): number {
  return Math.min(serverTime, Math.floor(nowMs / MS_PER_SECOND));
}

function statementOf(change: LeaseChange): [string, unknown[]] {
  const at = new Date(change.nowMs);
  if (change.kind === 'failed') return [UPSERT_FAILED_SQL, [at, change.error, change.keyId]];
  if (change.kind === 'cleared') {
    const { status, keyId, reason } = change;
    const server = lastServerTimeToStore(change.serverTime, change.nowMs);
    return [UPSERT_CLEARED_SQL, [status, keyId, server, at, reason]];
  }
  const { lease } = change;
  return [
    UPSERT_ACTIVE_SQL,
    [
      change.token,
      change.kid,
      lease.keyId,
      lease.tier,
      lease.maxAccounts,
      lease.issuedAt,
      lease.expiresAt,
      lastServerTimeToStore(lease.serverTime, change.nowMs),
      at,
    ],
  ];
}

export async function writeLease(
  client: Queryable,
  guard: LeaseWriteGuard,
  change: LeaseChange,
): Promise<LeaseWriteResult> {
  return inLicenseRole(client, async (c) => {
    if (!(await keyStillCurrent(c, guard))) return 'key_changed';
    const [sql, params] = statementOf(change);
    await c.query(sql, params);
    return 'written';
  });
}

export async function applyAccountCap(
  pool: pg.Pool,
  cap: number,
  adminEmails: readonly string[],
): Promise<void> {
  await asLicenseRole(pool, (c) => c.query(APPLY_CAP_SQL, [cap, [...adminEmails]]));
}

export async function withRenewalClaim<T>(
  pool: pg.Pool,
  fn: (client: Queryable) => Promise<T>,
): Promise<{ claimed: false } | { claimed: true; result: T }> {
  const client = await pool.connect();
  let healthy = true;
  try {
    const { rows } = await client.query<{ claimed: boolean }>(TRY_CLAIM_SQL);
    if (rows[0]?.claimed !== true) return { claimed: false };
    try {
      return { claimed: true, result: await fn(client) };
    } finally {
      healthy = await client.query(UNCLAIM_SQL).then(
        () => true,
        () => false,
      );
    }
  } finally {
    client.release(healthy ? undefined : new Error('renewal claim not released'));
  }
}
