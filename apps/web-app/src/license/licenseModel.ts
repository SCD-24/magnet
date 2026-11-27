import type { License, LicenseState } from '../apiTypes';

/** Where a registration request goes until the owner publishes a form (COMMERCIAL.md). */
export const REGISTRATION_EMAIL = 'glenn.chon@gmail.com';
/** The environment variable that holds the key. */
export const KEY_VARIABLE = 'MAGNET_LICENSE_KEY';
/** The example line an operator adds to their deploy config. */
export const KEY_SNIPPET = `${KEY_VARIABLE}=<paste the key here>`;

const STATES: ReadonlyArray<LicenseState> = [
  'trial',
  'unregistered',
  'valid',
  'grace',
  'expired',
  'invalid',
];
const TIERS: ReadonlyArray<string> = ['free', 'evaluation', 'paid'];
const MS_PER_DAY = 86400000;
const RENEW_WINDOW_DAYS = 30;

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function tierOf(value: unknown): License['tier'] {
  return typeof value === 'string' && TIERS.includes(value)
    ? (value as License['tier'])
    : undefined;
}

function accountsOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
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
  if (state === undefined) return null;
  return {
    state,
    holder: text(item.holder),
    tier: tierOf(item.tier),
    maxAccounts: accountsOf(item.maxAccounts),
    keyId: text(item.keyId),
    expiresAt: text(item.expiresAt),
    trialEndsAt: text(item.trialEndsAt),
    graceEndsAt: text(item.graceEndsAt),
    instanceId: text(item.instanceId),
    keySource: text(item.keySource),
  };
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

/** Label of a plan (the key's tier). */
export function planLabel(tier: License['tier']): string | undefined {
  if (tier === 'free') return 'Free';
  if (tier === 'evaluation') return 'Evaluation';
  return tier === 'paid' ? 'Paid' : undefined;
}

/** The text of the status badge; the words carry the meaning, colour does not. */
export function badgeLabel(license: License): string {
  switch (license.state) {
    case 'trial':
    case 'unregistered':
      return 'Not registered';
    case 'valid':
      return license.tier === 'evaluation' ? 'Valid, evaluation' : 'Valid';
    case 'grace':
      return 'Expired, grace period';
    case 'expired':
      return 'Expired';
    default:
      return 'Not valid';
  }
}

/** True when a key that is valid has more than 30 days left; false when that is not known. */
function farFromExpiry(license: License, now: number): boolean {
  if (license.state !== 'valid' || license.expiresAt === undefined) return false;
  const ends = new Date(license.expiresAt).getTime();
  return !Number.isNaN(ends) && (ends - now) / MS_PER_DAY > RENEW_WINDOW_DAYS;
}

/**
 * Whether the page offers the Get or renew section: every state except a valid key with more than
 * 30 days left.
 * @param license - the license.
 * @param now - the time in epoch milliseconds.
 */
export function offersKeySection(license: License, now: number): boolean {
  return !farFromExpiry(license, now);
}

/** What the call to action says: register a server that has no key, renew one that had. */
export function actionLabel(state: LicenseState): string {
  const first = state === 'trial' || state === 'unregistered' || state === 'invalid';
  return first ? 'Register this server' : 'Renew license';
}

/**
 * The registration link: an email to the owner that carries the instance ID and nothing else.
 * @param instanceId - this server's random ID, if the server gave one.
 */
export function registrationHref(instanceId: string | undefined): string {
  const subject = encodeURIComponent('Register my Magnet server');
  const body = encodeURIComponent(instanceId === undefined ? '' : `Instance ID: ${instanceId}\n`);
  return `mailto:${REGISTRATION_EMAIL}?subject=${subject}&body=${body}`;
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

const KEY_ERRORS: Readonly<Record<string, string>> = {
  key_empty: 'Paste your license key first.',
  key_too_large: 'That is too long to be a license key. Paste only the key from the email.',
  payload_too_large: 'That is too long to be a license key. Paste only the key from the email.',
  key_invalid:
    'This key is not valid. Check that you copied all of it. If it still fails, ask for a new key.',
  key_revoked: 'This key has been withdrawn. Ask for a new one.',
  invalid_body:
    'This key is not valid. Check that you copied all of it. If it still fails, ask for a new key.',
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
