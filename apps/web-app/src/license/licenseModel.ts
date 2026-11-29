import type { License, LicenseInvalidReason, LicenseState } from '../apiTypes';

/** The environment variable that holds the key. */
export const KEY_VARIABLE = 'MAGNET_LICENSE_KEY';
/** The example line an operator adds to their deploy config. */
export const KEY_SNIPPET = `${KEY_VARIABLE}=<paste the key here>`;
/** The environment variable that holds the license server's address. */
export const SERVER_VARIABLE = 'MAGNET_LICENSE_SERVER_URL';

const STATES: ReadonlyArray<LicenseState> = [
  'unregistered',
  'active',
  'expired',
  'revoked',
  'invalid',
];
const REASONS: ReadonlyArray<LicenseInvalidReason> = [
  'malformed_key',
  'unknown_key',
  'bound_elsewhere',
  'clock_rollback',
];

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function flag(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function accountsOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** The fields besides `state`; one of the wrong type is undefined. */
function details(item: Record<string, unknown>): Omit<License, 'state'> {
  return {
    reason: REASONS.find((known) => known === item.reason),
    tier: text(item.tier),
    maxAccounts: accountsOf(item.maxAccounts),
    keyId: text(item.keyId),
    leaseKeyId: text(item.leaseKeyId),
    expiresAt: text(item.expiresAt),
    lastRenewalOk: flag(item.lastRenewalOk),
    lastAttemptAt: text(item.lastAttemptAt),
    lastSuccessAt: text(item.lastSuccessAt),
    licenseServerUrl: text(item.licenseServerUrl),
    instanceId: text(item.instanceId),
    keySource: text(item.keySource),
  };
}

/**
 * Reads the `license` field of GET /v1/me. It is absent from older servers and may carry a state
 * this build does not know, so anything else than a known state gives null (the page then says
 * the server does not report license status). Fields of the wrong type are dropped.
 * @param raw - the value of `license` in the response body.
 * @returns the license, or null.
 */
export function parseLicense(raw: unknown): License | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const item = raw as Record<string, unknown>;
  const state = STATES.find((known) => known === item.state);
  return state === undefined ? null : { state, ...details(item) };
}

/**
 * A date for display: date only, in the browser's locale, in UTC so the day matches the key.
 * @param iso - an ISO 8601 timestamp.
 * @returns the text, or undefined when there is no valid date.
 */
export function formatDate(iso: string | undefined): string | undefined {
  if (iso === undefined) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(date);
}

/** The text of the status badge; the words carry the meaning, colour does not. */
export function badgeLabel(state: LicenseState): string {
  const labels: Record<LicenseState, string> = {
    unregistered: 'Not registered',
    active: 'Active',
    expired: 'Expired',
    revoked: 'Revoked',
    invalid: 'Not valid',
  };
  return labels[state];
}

/**
 * Why an `active` lease is not the key in use's own: the server's rejection `reason`, or a key that
 * differs from the one the lease was issued for (`no_key`: removed; `malformed_key`; `not_accepted`:
 * a new key the license server has not answered for yet).
 */
export type KeyProblem = LicenseInvalidReason | 'no_key' | 'not_accepted';

/**
 * The problem with the key in use while the lease of an earlier key still counts.
 * @param license - the license.
 * @returns the problem, or undefined when the lease is the key in use's own (or not active).
 */
export function keyProblem(license: License): KeyProblem | undefined {
  if (license.state !== 'active') return undefined;
  if (license.reason !== undefined) return license.reason;
  if (license.leaseKeyId === undefined || license.keyId === license.leaseKeyId) return undefined;
  if (license.keyId !== undefined) return 'not_accepted';
  return license.keySource === 'none' ? 'no_key' : 'malformed_key';
}

/** Whether the key in use is a new one, not the one the lease was issued for. */
export function isNewKey(license: License): boolean {
  return license.leaseKeyId !== undefined && license.keyId !== license.leaseKeyId;
}

/** What is wrong with a rejected or unusable key, as the end of "The key …". */
export const KEY_REASON_PHRASE: Readonly<Record<LicenseInvalidReason, string>> = {
  malformed_key: "isn't a Magnet license key",
  unknown_key: "isn't known to the license server",
  bound_elsewhere: 'is in use by another server',
  clock_rollback: "can't be checked because this server's clock went back",
};

/** "The previous lease counts only until 3 Dec 2026." */
export function previousLeaseText(expiresAt: string | undefined): string {
  return `The previous lease counts only until ${formatDate(expiresAt) ?? 'it expires'}.`;
}

/**
 * Whether the page offers the Get or renew section: every state except an `active` lease of the
 * key in use, which renews by itself.
 * @param license - the license.
 */
export function offersKeySection(license: License): boolean {
  return license.state !== 'active' || keyProblem(license) !== undefined;
}

/** What the register link says for a state. */
export function actionLabel(state: LicenseState): string {
  if (state === 'revoked') return 'Make a new key';
  return state === 'expired' ? 'Renew license' : 'Register this server';
}

/**
 * The register page of the license server. The address comes from the server's environment, so
 * only an http(s) one becomes a link.
 * @param serverUrl - the license server's base URL, if one is set.
 * @returns the link, or undefined.
 */
export function registerHref(serverUrl: string | undefined): string | undefined {
  if (serverUrl === undefined || !/^https?:\/\//i.test(serverUrl)) return undefined;
  return `${serverUrl.replace(/\/+$/, '')}/register`;
}

/**
 * Whether the server has a key and a license server but its last lease request failed, so it is
 * still `unregistered`.
 * @param license - the license, or null.
 */
export function awaitsLease(license: License | null): boolean {
  if (license?.state !== 'unregistered' || license.lastRenewalOk !== false) return false;
  return license.keySource !== 'none' && license.licenseServerUrl !== undefined;
}

/** Where the key in use comes from, as far as the page can act on it. */
export type KeyOrigin = 'environment' | 'settings' | 'none' | 'unknown';

/**
 * Where the key comes from. A server older than this page says `environment` or nothing, and then
 * the page offers no paste field (its PUT route does not exist).
 * @param license - the license.
 */
export function keyOrigin(license: License): KeyOrigin {
  const source = license.keySource;
  return source === 'environment' || source === 'settings' || source === 'none'
    ? source
    : 'unknown';
}

const KEY_NOT_ONE =
  'That is not a Magnet license key. Copy the whole key from the license server and paste it again.';
const KEY_TOO_LONG =
  'That is too long to be a license key. Paste only the key from the license server.';
const KEY_ERRORS: Readonly<Record<string, string>> = {
  key_empty: 'Paste your license key first.',
  key_too_large: KEY_TOO_LONG,
  payload_too_large: KEY_TOO_LONG,
  key_malformed: KEY_NOT_ONE,
  invalid_body: KEY_NOT_ONE,
  key_from_environment: "This server's key is set in its deploy settings. Reload this page.",
};
const KEY_FORBIDDEN = 'Only administrators can save a license key.';
const KEY_FAILED =
  'The key could not be saved. Try again. If it keeps failing, check the platform-api logs.';
const HTTP_FORBIDDEN = 403;

/**
 * The sentence under the paste field for a failed save. The server's code picks it; a 403 and
 * anything unknown (network, 5xx, an older server with no such route) get fixed sentences. The
 * text never repeats what the user pasted.
 * @param reason - `ApiError.reason`, the server's code, or '' when there is none.
 * @param error - the thrown value, to tell a 403 from the rest.
 */
export function keyErrorText(reason: string, error?: unknown): string {
  if ((error as { status?: unknown } | undefined)?.status === HTTP_FORBIDDEN) return KEY_FORBIDDEN;
  return KEY_ERRORS[reason] ?? KEY_FAILED;
}
