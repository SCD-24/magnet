import { computeLicenseStatus, verifyLicenseKey } from '@magnet/service-kit';
import type { LicenseStatus, Logger } from '@magnet/service-kit';
import type pg from 'pg';

/** Where the license key comes from in this version: the server environment only. */
export const LICENSE_KEY_SOURCE = 'environment';

/** Dependencies of {@link readLicense}. */
export interface LicenseDeps {
  pool: pg.Pool;
  /** MAGNET_LICENSE_KEY as configured; unset or empty means no key. Never logged or returned. */
  licenseKey?: string | undefined;
  /** Clock in epoch milliseconds (tests); defaults to `Date.now`. */
  now?: (() => number) | undefined;
  logger?: Logger | undefined;
}

/** `license` in the GET /v1/me body for an administrator. Dates are ISO 8601 UTC. */
export interface AdminLicense {
  state: LicenseStatus['state'];
  /** Present for `valid`, `grace` and `expired`. */
  holder?: string;
  tier?: 'free' | 'evaluation' | 'paid';
  /** Account band from the key; null means none. Not enforced. */
  maxAccounts?: number | null;
  keyId?: string;
  expiresAt?: string;
  /** Present for `trial`. */
  trialEndsAt?: string;
  /** Present for `grace`. */
  graceEndsAt?: string;
  /** Random id of this server, for the registration link. */
  instanceId: string;
  keySource: typeof LICENSE_KEY_SOURCE;
}

/** `license` in the GET /v1/me body for everyone else: the state and nothing else. */
export interface MemberLicense {
  state: LicenseStatus['state'];
}

const SELECT_INSTANCE_SQL = 'SELECT instance_id, first_started_at FROM runtime.instance';
const MS_PER_SECOND = 1000;

/**
 * An epoch-seconds value as ISO 8601 UTC. A value `Date` cannot represent gives undefined, so a
 * odd signed value never makes GET /v1/me throw.
 * @param seconds - epoch seconds.
 */
function isoOf(seconds: number): string | undefined {
  const date = new Date(seconds * MS_PER_SECOND);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** The fields of {@link AdminLicense} that come from the status, without the missing ones. */
function statusFields(status: LicenseStatus): Omit<AdminLicense, 'instanceId' | 'keySource'> {
  const { claims } = status;
  const dates = {
    expiresAt: claims && isoOf(claims.expiresAt),
    trialEndsAt: status.trialEndsAt === undefined ? undefined : isoOf(status.trialEndsAt),
    graceEndsAt: status.graceEndsAt === undefined ? undefined : isoOf(status.graceEndsAt),
  };
  const present = Object.entries({
    holder: claims?.holder,
    tier: claims?.tier,
    maxAccounts: claims?.maxAccounts,
    keyId: claims?.keyId,
    ...dates,
  }).filter(([, value]) => value !== undefined);
  return { state: status.state, ...Object.fromEntries(present) };
}

/**
 * The license for GET /v1/me: the key checked offline, the clock and the first start stored in
 * `runtime.instance` (migration 0245). It never throws: a failed read answers undefined and the
 * caller leaves `license` out, so the web app shows "this server does not report license status"
 * and nothing else breaks. Administrators get the details and the instance id; everyone else gets
 * the state only.
 * @param deps - pool, key and clock.
 * @param isAdmin - whether the caller is an administrator.
 * @returns the license object, or undefined when the instance row could not be read.
 */
export async function readLicense(
  deps: LicenseDeps,
  isAdmin: boolean,
): Promise<AdminLicense | MemberLicense | undefined> {
  try {
    const { rows } = await deps.pool.query<{ instance_id: string; first_started_at: Date }>(
      SELECT_INSTANCE_SQL,
    );
    const row = rows[0];
    if (row === undefined) throw new Error('runtime.instance has no row');
    const nowSeconds = Math.floor((deps.now?.() ?? Date.now()) / MS_PER_SECOND);
    const startedSeconds = Math.floor(row.first_started_at.getTime() / MS_PER_SECOND);
    const result = await verifyLicenseKey(deps.licenseKey);
    const status = computeLicenseStatus(result, nowSeconds, startedSeconds);
    if (!isAdmin) return { state: status.state };
    return {
      ...statusFields(status),
      instanceId: row.instance_id,
      keySource: LICENSE_KEY_SOURCE,
    };
  } catch (err) {
    deps.logger?.warn({ err }, 'license status unavailable; GET /v1/me omits license');
    return undefined;
  }
}
