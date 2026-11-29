/**
 * The license lease row (`runtime.instance_lease`, migration 0249), the saved key
 * (`runtime.instance_license`, 0246) and `registry.apply_account_cap` (0250), all reached as the
 * NOLOGIN role platform_api_license with `SET LOCAL ROLE` inside a transaction.
 *
 * `response_jws` is the only source of truth. The decoded columns are written for display and are
 * never read here: no SELECT in this module names `max_accounts`, `tier`, `issued_at`,
 * `expires_at` or `kid`, so no caller can drive a decision from them. The role has no DELETE, so
 * "delete the lease" clears the token and the decoded columns in place.
 *
 * Every write is guarded by the key it was made for: in the same transaction the saved key is read
 * `FOR SHARE` and compared, so an answer for a key that was replaced while the request ran is
 * dropped, and a concurrent `PUT /v1/admin/license` waits for the write to commit.
 */
import { normalizeLicenseKey } from '@magnet/service-kit';
import type { LeaseClaims, LeaseReason } from '@magnet/service-kit';
import type pg from 'pg';

/** `status` of the lease row (CHECK in 0249). */
export type LeaseRowStatus = 'none' | 'active' | 'revoked' | 'invalid';

/** What is read back from the lease row: the raw token and the bookkeeping, no decoded claim. */
export interface LeaseRow {
  status: LeaseRowStatus;
  /** The raw signed token; null when no lease is held. */
  responseJws: string | null;
  /** key_id the row was last written for (the held lease's, or the rejected key's). */
  keyId: string | null;
  lastServerTime: Date | null;
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  lastRenewalOk: boolean | null;
  lastError: string | null;
  /** key_id of the key `lastError` was recorded for (0251); display only. */
  lastErrorKeyId: string | null;
}

/** The key a write was made for. With an environment key the saved key is not consulted. */
export interface LeaseWriteGuard {
  keyId: string;
  fromEnvironment: boolean;
}

/** A change to the lease row, per the handling rules of a license-server answer. */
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

/** Result of {@link writeLease}: `key_changed` means the key was replaced and nothing was written. */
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
/** One renewal at a time across replicas (session advisory lock on a fixed key). */
const TRY_CLAIM_SQL =
  "SELECT pg_try_advisory_lock(hashtextextended('runtime.instance_lease', 0)) AS claimed";
const UNCLAIM_SQL = "SELECT pg_advisory_unlock(hashtextextended('runtime.instance_lease', 0))";

/** Anything that runs a query: a pool or one checked-out client. */
type Queryable = Pick<pg.PoolClient, 'query'>;

/**
 * Run `fn` in a transaction as platform_api_license on `client`; rolled back on any error.
 * @param client - a checked-out client.
 * @param fn - the statements.
 */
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

/**
 * Run `fn` as platform_api_license on a client of `pool`.
 * @param pool - pool of platform-api.
 * @param fn - the statements.
 */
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

/** Map the raw row to {@link LeaseRow}. */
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

/**
 * Read the saved key (unless the environment key is used) and the lease row in one transaction.
 * @param pool - pool of platform-api.
 * @param readSavedKey - false when MAGNET_LICENSE_KEY is set: the saved key is then not read.
 * @returns the saved key (undefined when none) and the row (undefined when none).
 */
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

/** Whether the key the write was made for is still the one in use (read FOR SHARE). */
async function keyStillCurrent(c: Queryable, guard: LeaseWriteGuard): Promise<boolean> {
  if (guard.fromEnvironment) return true;
  const { rows } = await c.query<{ license_key: string }>(SELECT_KEY_FOR_SHARE_SQL);
  const saved = normalizeLicenseKey(rows[0]?.license_key);
  return saved.ok && saved.keyId === guard.keyId;
}

/**
 * The last server time to store, epoch seconds: the server's signed `server_time`, but never later
 * than the local receive time. A license server whose clock runs ahead then cannot make the next
 * check see a clock rollback (checkLeaseTime compares local now with this stored value only).
 * @param serverTime - `server_time` of the verified answer, seconds.
 * @param nowMs - local receive time, milliseconds.
 * @returns the value for last_server_time.
 */
export function lastServerTimeToStore(serverTime: number, nowMs: number): number {
  return Math.min(serverTime, Math.floor(nowMs / MS_PER_SECOND));
}

/** The statement and parameters of one change. */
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

/**
 * Write one change, only while the key it was made for is still in use.
 * @param client - the client that holds the renewal claim (or any client).
 * @param guard - the key the request was made with.
 * @param change - what to write.
 * @returns `written`, or `key_changed` when the key was replaced and nothing was written.
 */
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

/**
 * Suspend or restore accounts to the verified cap (`registry.apply_account_cap`).
 * @param pool - pool of platform-api.
 * @param cap - the verified cap; never a fallback caused by an internal error.
 * @param adminEmails - the current MAGNET_ADMIN_EMAILS list.
 */
export async function applyAccountCap(
  pool: pg.Pool,
  cap: number,
  adminEmails: readonly string[],
): Promise<void> {
  await asLicenseRole(pool, (c) => c.query(APPLY_CAP_SQL, [cap, [...adminEmails]]));
}

/**
 * Run `fn` holding the renewal claim, a session advisory lock, so one replica requests at a time.
 * The lock dies with the session, so a crashed holder never blocks the others.
 * @param pool - pool of platform-api.
 * @param fn - the request and the write, on the claiming client.
 * @returns `{ claimed: false }` when another replica holds it, else the result of `fn`.
 */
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
    // A client whose unlock failed is destroyed, which ends its session and frees the lock.
    client.release(healthy ? undefined : new Error('renewal claim not released'));
  }
}
