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

export type LicenseKeySource = 'environment' | 'settings' | 'none';

export interface LicenseDeps {
  pool: pg.Pool;
  licenseKey?: string | undefined;
  licenseServerUrl?: string | undefined;
  nodeEnv?: string | undefined;
  now?: (() => number) | undefined;
  logger?: Logger | undefined;
  licensePublicKeys?: VerifyLeaseOptions['publicKeys'];
}

export interface AdminLicense {
  state: LicenseStatus['state'];
  reason?: NonNullable<LicenseStatus['reason']>;
  tier?: string;
  maxAccounts: number;
  keyId?: string;
  leaseKeyId?: string;
  expiresAt?: string;
  lastRenewalOk: boolean | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  licenseServerUrl: string | null;
  instanceId: string;
  keySource: LicenseKeySource;
}

export interface MemberLicense {
  state: LicenseStatus['state'];
}

export interface LicenseContext {
  key: NormalizedLicenseKey;
  keySource: LicenseKeySource;
  instanceId: string;
  firstStartedAt: Date;
  row: LeaseRow | undefined;
  endpoint: URL | undefined;
}

const SELECT_INSTANCE_SQL = 'SELECT instance_id, first_started_at FROM runtime.instance';
const UPSERT_KEY_SQL = `INSERT INTO runtime.instance_license (singleton, license_key, key_id, set_by)
  VALUES (true, $1, $2, $3)
  ON CONFLICT (singleton) DO UPDATE
  SET license_key = EXCLUDED.license_key, key_id = EXCLUDED.key_id,
      set_by = EXCLUDED.set_by, set_at = now()`;
const MS_PER_SECOND = 1000;
export const UNLICENSED_ACCOUNT_CAP = 1;
const REJECTIONS: readonly string[] = ['unknown_key', 'bound_elsewhere'];

export function isEnvironmentKeySet(licenseKey: string | undefined): boolean {
  const key = normalizeLicenseKey(licenseKey);
  return key.ok || key.reason !== 'empty';
}

export async function saveLicenseKey(pool: pg.Pool, key: string, userId: string): Promise<void> {
  await asLicenseRole(pool, (c) => c.query(UPSERT_KEY_SQL, [key, computeKeyId(key), userId]));
}

const nowMs = (deps: LicenseDeps): number => (deps.now ?? Date.now)();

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

export function lastServerSeconds(row: LeaseRow | undefined): number | null {
  const at = row?.lastServerTime;
  return at ? Math.floor(at.getTime() / MS_PER_SECOND) : null;
}

function rejectionOf(row: LeaseRow | undefined, keyId: string): LeaseReason | null {
  if (row === undefined) return null;
  if (row.status === 'revoked') return row.keyId === keyId ? 'revoked' : null;
  return row.lastErrorKeyId === keyId &&
    row.lastError !== null &&
    REJECTIONS.includes(row.lastError)
    ? (row.lastError as LeaseReason)
    : null;
}

function withCountingLease(status: LicenseStatus, input: LicenseStatusInput): LicenseStatus {
  const { lease, rejection } = input;
  if (lease === null) return status;
  if (checkLeaseTime(lease, input.nowSeconds, input.lastServerTimeSeconds) !== 'valid') {
    return status;
  }
  if (status.state === 'active') {
    return rejection && rejection !== 'revoked' ? { ...status, reason: rejection } : status;
  }
  if (status.state === 'invalid' && status.reason === 'malformed_key') {
    return { state: 'active', lease, reason: 'malformed_key' };
  }
  return status.state === 'unregistered' ? { state: 'active', lease } : status;
}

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

function isoOf(seconds: number): string | undefined {
  const date = new Date(seconds * MS_PER_SECOND);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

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
