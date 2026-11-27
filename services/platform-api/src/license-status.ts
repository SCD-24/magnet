import { computeLicenseStatus, normalizeLicenseKey, verifyLicenseKey } from '@magnet/service-kit';
import type { LicenseKeyResult, LicenseStatus, Logger } from '@magnet/service-kit';
import type pg from 'pg';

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
  /** Clock in epoch milliseconds (tests); defaults to `Date.now`. */
  now?: (() => number) | undefined;
  logger?: Logger | undefined;
  /**
   * Test seam: the key verifier. Production never sets it, so `verifyLicenseKey` with the embedded
   * public keys is the only verifier there (#1046 I1: no public key from a request, env or config).
   */
  licenseVerifier?: ((raw: unknown) => Promise<LicenseKeyResult>) | undefined;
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
  keySource: LicenseKeySource;
}

/** `license` in the GET /v1/me body for everyone else: the state and nothing else. */
export interface MemberLicense {
  state: LicenseStatus['state'];
}

const SELECT_INSTANCE_SQL = 'SELECT instance_id, first_started_at FROM runtime.instance';
/** Only platform_api_license can read or write runtime.instance_license (migration 0246). */
const LICENSE_ROLE_SQL = 'SET LOCAL ROLE platform_api_license';
const SELECT_KEY_SQL = 'SELECT license_key FROM runtime.instance_license';
const UPSERT_KEY_SQL = `INSERT INTO runtime.instance_license (singleton, license_key, key_id, set_by)
  VALUES (true, $1, $2, $3)
  ON CONFLICT (singleton) DO UPDATE
  SET license_key = EXCLUDED.license_key, key_id = EXCLUDED.key_id,
      set_by = EXCLUDED.set_by, set_at = now()`;
const MS_PER_SECOND = 1000;

/**
 * Whether MAGNET_LICENSE_KEY counts as set: not empty after {@link normalizeLicenseKey}. The one
 * test behind the key `readLicense` uses, `keySource` and the 409 of PUT /v1/admin/license, so the
 * three cannot disagree.
 * @param licenseKey - MAGNET_LICENSE_KEY as configured.
 */
export function isEnvironmentKeySet(licenseKey: string | undefined): boolean {
  return typeof licenseKey === 'string' && normalizeLicenseKey(licenseKey) !== '';
}

/**
 * Run `fn` in a transaction as platform_api_license. It never gets the key of a request, only
 * what the verifier returned, and the transaction is rolled back on any error.
 */
async function asLicenseRole<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(LICENSE_ROLE_SQL);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** The key an administrator saved in Settings, or undefined when there is none. */
async function readStoredKey(pool: pg.Pool): Promise<string | undefined> {
  const { rows } = await asLicenseRole(pool, (client) =>
    client.query<{ license_key: string }>(SELECT_KEY_SQL),
  );
  return rows[0]?.license_key;
}

/**
 * Save the key an administrator pasted: one row, last write wins. Call it only with a key that
 * `verifyLicenseKey` accepted, and take `keyId` from its claims, never from the request.
 * @param pool - pool of platform-api.
 * @param key - the normalised key.
 * @param keyId - `key_id` of the verified claims.
 * @param userId - the administrator who saved it.
 */
export async function saveLicenseKey(
  pool: pg.Pool,
  key: string,
  keyId: string,
  userId: string,
): Promise<void> {
  await asLicenseRole(pool, (client) => client.query(UPSERT_KEY_SQL, [key, keyId, userId]));
}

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
 * The status of the key in use and where it came from. The environment key wins when it is set;
 * the stored key is not even read then.
 * @param deps - pool, environment key, clock and the test seam.
 * @param firstStartedAt - `first_started_at` of runtime.instance.
 */
async function currentStatus(
  deps: LicenseDeps,
  firstStartedAt: Date,
): Promise<{ status: LicenseStatus; keySource: LicenseKeySource }> {
  const nowSeconds = Math.floor((deps.now?.() ?? Date.now()) / MS_PER_SECOND);
  const startedSeconds = Math.floor(firstStartedAt.getTime() / MS_PER_SECOND);
  const fromEnvironment = isEnvironmentKeySet(deps.licenseKey);
  const stored = fromEnvironment ? undefined : await readStoredKey(deps.pool);
  const keySource: LicenseKeySource = fromEnvironment
    ? 'environment'
    : stored === undefined
      ? 'none'
      : 'settings';
  const verify = deps.licenseVerifier ?? verifyLicenseKey;
  const result = await verify(fromEnvironment ? deps.licenseKey : stored);
  return { status: computeLicenseStatus(result, nowSeconds, startedSeconds), keySource };
}

/**
 * The key status and the instance row for the usage report loop, read again on every attempt (a key
 * can expire or be revoked during the day). It never throws: a failed read answers undefined and
 * logs only the Postgres error code.
 * @param deps - pool, environment key and clock.
 */
export async function readLicenseForReport(
  deps: LicenseDeps,
): Promise<
  { status: LicenseStatus; instance: { instanceId: string; firstStartedAt: Date } } | undefined
> {
  try {
    const { rows } = await deps.pool.query<{ instance_id: string; first_started_at: Date }>(
      SELECT_INSTANCE_SQL,
    );
    const row = rows[0];
    if (row === undefined) throw new Error('runtime.instance has no row');
    const { status } = await currentStatus(deps, row.first_started_at);
    return {
      status,
      instance: { instanceId: row.instance_id, firstStartedAt: row.first_started_at },
    };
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
 * The license for GET /v1/me: the key checked offline, the clock and the first start stored in
 * `runtime.instance` (migration 0245). The key is MAGNET_LICENSE_KEY when that is set, otherwise
 * the one an administrator saved in Settings (`runtime.instance_license`, migration 0246); it is
 * never returned or logged. It never throws: a failed read answers undefined and the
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
    const { status, keySource } = await currentStatus(deps, row.first_started_at);
    if (!isAdmin) return { state: status.state };
    return {
      ...statusFields(status),
      instanceId: row.instance_id,
      keySource,
    };
  } catch (err) {
    deps.logger?.warn({ err }, 'license status unavailable; GET /v1/me omits license');
    return undefined;
  }
}
