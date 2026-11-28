import {
  checkLeaseTime,
  computeKeyId,
  computeLicenseStatus,
  normalizeLicenseKey,
} from '@magnet/service-kit';
import type {
  LeaseReason,
  LicenseStatus,
  LicenseStatusInput,
  Logger,
  NormalizedLicenseKey,
  VerifyLeaseOptions,
} from '@magnet/service-kit';
import type pg from 'pg';
import { heldLeaseClaims } from './held-lease.js';
import { LEASES_PATH, leaseEndpointOf } from './lease-client.js';
import { asLicenseRole, readLeaseState } from './lease-store.js';
import type { LeaseRow } from './lease-store.js';

/**
 * Where the key in use comes from. `environment`: MAGNET_LICENSE_KEY is set (it always wins).
 * `settings`: no environment key, and an administrator saved one (PUT /v1/admin/license). `none`:
 * neither.
 */
export type LicenseKeySource = 'environment' | 'settings' | 'none';

/** Dependencies of {@link readLicense}. */
export interface LicenseDeps {
  pool: pg.Pool;
  /** MAGNET_LICENSE_KEY as configured; unset or empty means no key. Never logged or returned. */
  licenseKey?: string | undefined;
  /** MAGNET_LICENSE_SERVER_URL as configured; unset means no license server (cap 1). */
  licenseServerUrl?: string | undefined;
  /** `NODE_ENV`; defaults to `process.env.NODE_ENV` (https only in production). */
  nodeEnv?: string | undefined;
  /** Clock in epoch milliseconds (tests); defaults to `Date.now`. */
  now?: (() => number) | undefined;
  logger?: Logger | undefined;
  /**
   * Test-only override of the compiled-in lease public keys. Production never sets it (#1046 I1:
   * no public key from a request, env or config).
   */
  licensePublicKeys?: VerifyLeaseOptions['publicKeys'];
}

/** `license` in the GET /v1/me body for an administrator. Dates are ISO 8601 UTC. */
export interface AdminLicense {
  state: LicenseStatus['state'];
  /**
   * Present for `invalid`; also for `active` when the key in use was rejected (`unknown_key`,
   * `bound_elsewhere`) or is `malformed_key` while an earlier lease still counts.
   */
  reason?: NonNullable<LicenseStatus['reason']>;
  /** Tier of the verified lease; present for `active` and `expired`. */
  tier?: string;
  /** The effective verified account cap: the lease's max_accounts while `active`, else 1. */
  maxAccounts: number;
  /** key_id of the key in use; present when a well-formed key is set. */
  keyId?: string;
  /** key_id the shown lease was issued for; differs from `keyId` after a key change. */
  leaseKeyId?: string;
  /** expires_at of the verified lease; present for `active` and `expired`. */
  expiresAt?: string;
  /**
   * Whether the last lease request succeeded; null before the first one, and while the key in use
   * is missing or malformed (no request can be made with it, so no renewal is reported).
   */
  lastRenewalOk: boolean | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  /** The license server's base URL as used, or null when none is configured (or it is unusable). */
  licenseServerUrl: string | null;
  /** Random id of this server, for the registration link. */
  instanceId: string;
  keySource: LicenseKeySource;
}

/** `license` in the GET /v1/me body for everyone else: the state and nothing else. */
export interface MemberLicense {
  state: LicenseStatus['state'];
}

/** Everything the license state is computed from, read in one go. */
export interface LicenseContext {
  key: NormalizedLicenseKey;
  keySource: LicenseKeySource;
  instanceId: string;
  firstStartedAt: Date;
  /** The lease row, or undefined before the first request. */
  row: LeaseRow | undefined;
  /** The lease endpoint, or undefined when no usable MAGNET_LICENSE_SERVER_URL is set. */
  endpoint: URL | undefined;
}

const SELECT_INSTANCE_SQL = 'SELECT instance_id, first_started_at FROM runtime.instance';
const UPSERT_KEY_SQL = `INSERT INTO runtime.instance_license (singleton, license_key, key_id, set_by)
  VALUES (true, $1, $2, $3)
  ON CONFLICT (singleton) DO UPDATE
  SET license_key = EXCLUDED.license_key, key_id = EXCLUDED.key_id,
      set_by = EXCLUDED.set_by, set_at = now()`;
const MS_PER_SECOND = 1000;
/** The cap without a valid lease. */
export const UNLICENSED_ACCOUNT_CAP = 1;
const REJECTIONS: readonly string[] = ['unknown_key', 'bound_elsewhere'];

/**
 * Whether MAGNET_LICENSE_KEY counts as set: not empty after whitespace is removed. The one test
 * behind the key in use, `keySource` and the 409 of PUT /v1/admin/license, so they cannot disagree.
 * @param licenseKey - MAGNET_LICENSE_KEY as configured.
 */
export function isEnvironmentKeySet(licenseKey: string | undefined): boolean {
  const key = normalizeLicenseKey(licenseKey);
  return key.ok || key.reason !== 'empty';
}

/**
 * Save the key an administrator pasted: one row, last write wins. `key` is the normalised key;
 * its key_id is computed here, never taken from the request.
 * @param pool - pool of platform-api.
 * @param key - the normalised key.
 * @param userId - the administrator who saved it.
 */
export async function saveLicenseKey(pool: pg.Pool, key: string, userId: string): Promise<void> {
  await asLicenseRole(pool, (c) => c.query(UPSERT_KEY_SQL, [key, computeKeyId(key), userId]));
}

/** Epoch milliseconds now. */
const nowMs = (deps: LicenseDeps): number => (deps.now ?? Date.now)();

/**
 * Read the key in use, the instance row and the lease row. Throws on a database error.
 * @param deps - pool, key, URL and clock.
 */
export async function readLicenseContext(deps: LicenseDeps): Promise<LicenseContext> {
  const { rows } = await deps.pool.query<{ instance_id: string; first_started_at: Date }>(
    SELECT_INSTANCE_SQL,
  );
  const instance = rows[0];
  if (instance === undefined) throw new Error('runtime.instance has no row');
  const fromEnvironment = isEnvironmentKeySet(deps.licenseKey);
  const { savedKey, row } = await readLeaseState(deps.pool, !fromEnvironment);
  const keySource: LicenseKeySource = fromEnvironment
    ? 'environment'
    : savedKey === undefined
      ? 'none'
      : 'settings';
  return {
    key: normalizeLicenseKey(fromEnvironment ? deps.licenseKey : savedKey),
    keySource,
    instanceId: instance.instance_id,
    firstStartedAt: instance.first_started_at,
    row,
    endpoint: leaseEndpointOf(deps.licenseServerUrl, deps.nodeEnv ?? process.env.NODE_ENV),
  };
}

/** The stored last_server_time in epoch seconds, or null. */
export function lastServerSeconds(row: LeaseRow | undefined): number | null {
  const at = row?.lastServerTime;
  return at ? Math.floor(at.getTime() / MS_PER_SECOND) : null;
}

/** The verified rejection recorded for this key, if any. */
function rejectionOf(row: LeaseRow | undefined, keyId: string): LeaseReason | null {
  if (row === undefined) return null;
  if (row.status === 'revoked') return row.keyId === keyId ? 'revoked' : null;
  return row.lastErrorKeyId === keyId &&
    row.lastError !== null &&
    REJECTIONS.includes(row.lastError)
    ? (row.lastError as LeaseReason)
    : null;
}

/**
 * The status with an earlier lease that still counts while the key in use has a problem (a new
 * key rejected, a malformed key, no key): `active` with that lease, the problem as `reason`.
 */
function withCountingLease(status: LicenseStatus, input: LicenseStatusInput): LicenseStatus {
  const { lease, rejection } = input;
  if (lease === null) return status;
  if (checkLeaseTime(lease, input.nowSeconds, input.lastServerTimeSeconds) !== 'valid') {
    return status;
  }
  if (status.state === 'active') {
    // computeLicenseStatus answers `revoked` before `active`, so only a rejection is left here.
    return rejection && rejection !== 'revoked' ? { ...status, reason: rejection } : status;
  }
  if (status.state === 'invalid' && status.reason === 'malformed_key') {
    return { state: 'active', lease, reason: 'malformed_key' };
  }
  return status.state === 'unregistered' ? { state: 'active', lease } : status;
}

/**
 * The license state from the stored, verified token, whichever key it was issued for (the same
 * lease the cap counts, held-lease.ts). With no usable license server URL the state is
 * `unregistered`. Never reads a decoded column.
 * @param ctx - from {@link readLicenseContext}.
 * @param deps - clock and the test-only key map.
 */
export async function licenseStatusOf(
  ctx: LicenseContext,
  deps: LicenseDeps,
): Promise<LicenseStatus> {
  if (ctx.endpoint === undefined) return { state: 'unregistered' };
  const options = { publicKeys: deps.licensePublicKeys };
  const input: LicenseStatusInput = {
    key: ctx.key,
    lease: await heldLeaseClaims(ctx.row?.responseJws, ctx.instanceId, options),
    rejection: ctx.key.ok ? rejectionOf(ctx.row, ctx.key.keyId) : null,
    nowSeconds: Math.floor(nowMs(deps) / MS_PER_SECOND),
    lastServerTimeSeconds: lastServerSeconds(ctx.row),
  };
  return withCountingLease(computeLicenseStatus(input), input);
}

/**
 * An epoch-seconds value as ISO 8601 UTC, or undefined when `Date` cannot represent it.
 * @param seconds - epoch seconds.
 */
function isoOf(seconds: number): string | undefined {
  const date = new Date(seconds * MS_PER_SECOND);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** The fields that come from the status, without the missing ones. */
function statusFields(
  status: LicenseStatus,
): Pick<AdminLicense, 'state' | 'reason' | 'leaseKeyId' | 'tier' | 'expiresAt' | 'maxAccounts'> {
  const { lease } = status;
  const present = Object.entries({
    reason: status.reason,
    leaseKeyId: lease?.keyId,
    tier: lease?.tier,
    expiresAt: lease && isoOf(lease.expiresAt),
  }).filter(([, value]) => value !== undefined);
  const maxAccounts =
    status.state === 'active' && lease ? lease.maxAccounts : UNLICENSED_ACCOUNT_CAP;
  return { state: status.state, maxAccounts, ...Object.fromEntries(present) };
}

/** The administrator's license object. */
function adminLicense(ctx: LicenseContext, status: LicenseStatus): AdminLicense {
  const row = ctx.row;
  return {
    ...statusFields(status),
    ...(ctx.key.ok ? { keyId: ctx.key.keyId } : {}),
    lastRenewalOk: ctx.key.ok ? (row?.lastRenewalOk ?? null) : null,
    lastAttemptAt: row?.lastAttemptAt?.toISOString() ?? null,
    lastSuccessAt: row?.lastSuccessAt?.toISOString() ?? null,
    licenseServerUrl: ctx.endpoint ? ctx.endpoint.href.slice(0, -LEASES_PATH.length) : null,
    instanceId: ctx.instanceId,
    keySource: ctx.keySource,
  };
}

/**
 * The key status and the instance row for the usage report loop, read again on every attempt. It
 * never throws: a failed read answers undefined and logs only the Postgres error code.
 * @param deps - pool, key, URL and clock.
 */
export async function readLicenseForReport(
  deps: LicenseDeps,
): Promise<
  { status: LicenseStatus; instance: { instanceId: string; firstStartedAt: Date } } | undefined
> {
  try {
    const ctx = await readLicenseContext(deps);
    const status = await licenseStatusOf(ctx, deps);
    return { status, instance: { instanceId: ctx.instanceId, firstStartedAt: ctx.firstStartedAt } };
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    deps.logger?.warn(
      { event: 'usage_report.status_unreadable', ...(typeof code === 'string' ? { code } : {}) },
      'usage report skipped: license status unavailable',
    );
    return undefined;
  }
}

/**
 * The license for GET /v1/me, from the stored lease token verified on every read
 * (`runtime.instance_lease`, migration 0249) and the key in use: MAGNET_LICENSE_KEY when set,
 * otherwise the one an administrator saved (`runtime.instance_license`, 0246); the key is never
 * returned or logged. It never throws: a failed read answers undefined and the caller leaves
 * `license` out. Administrators get the details; everyone else gets the state only.
 * @param deps - pool, key, URL and clock.
 * @param isAdmin - whether the caller is an administrator.
 * @returns the license object, or undefined when it could not be read.
 */
export async function readLicense(
  deps: LicenseDeps,
  isAdmin: boolean,
): Promise<AdminLicense | MemberLicense | undefined> {
  try {
    const ctx = await readLicenseContext(deps);
    const status = await licenseStatusOf(ctx, deps);
    return isAdmin ? adminLicense(ctx, status) : { state: status.state };
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    deps.logger?.warn(
      { event: 'license.status_unreadable', ...(typeof code === 'string' ? { code } : {}) },
      'license status unavailable; GET /v1/me omits license',
    );
    return undefined;
  }
}
