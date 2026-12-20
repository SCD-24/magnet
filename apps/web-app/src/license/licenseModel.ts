import type { License, LicenseInvalidReason, LicenseState } from '../apiTypes';

export const KEY_VARIABLE = 'MAGNET_LICENSE_KEY';
export const KEY_SNIPPET = `${KEY_VARIABLE}=<paste the key here>`;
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

export function parseLicense(raw: unknown): License | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const item = raw as Record<string, unknown>;
  const state = STATES.find((known) => known === item.state);
  return state === undefined ? null : { state, ...details(item) };
}

export function formatDate(iso: string | undefined): string | undefined {
  if (iso === undefined) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(date);
}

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

export type KeyProblem = LicenseInvalidReason | 'no_key' | 'not_accepted';

export function keyProblem(license: License): KeyProblem | undefined {
  if (license.state !== 'active') return undefined;
  if (license.reason !== undefined) return license.reason;
  if (license.leaseKeyId === undefined || license.keyId === license.leaseKeyId) return undefined;
  if (license.keyId !== undefined) return 'not_accepted';
  return license.keySource === 'none' ? 'no_key' : 'malformed_key';
}

export function isNewKey(license: License): boolean {
  return license.leaseKeyId !== undefined && license.keyId !== license.leaseKeyId;
}

export const KEY_REASON_PHRASE: Readonly<Record<LicenseInvalidReason, string>> = {
  malformed_key: "isn't a Magnet license key",
  unknown_key: "isn't known to the license server",
  bound_elsewhere: 'is in use by another server',
  clock_rollback: "can't be checked because this server's clock went back",
};

export function previousLeaseText(expiresAt: string | undefined): string {
  return `The previous lease counts only until ${formatDate(expiresAt) ?? 'it expires'}.`;
}

export function offersKeySection(license: License): boolean {
  return license.state !== 'active' || keyProblem(license) !== undefined;
}

export function actionLabel(state: LicenseState): string {
  if (state === 'revoked') return 'Make a new key';
  return state === 'expired' ? 'Renew license' : 'Register this server';
}

export function registerHref(serverUrl: string | undefined): string | undefined {
  if (serverUrl === undefined || !/^https?:\/\//i.test(serverUrl)) return undefined;
  return `${serverUrl.replace(/\/+$/, '')}/register`;
}

export function awaitsLease(license: License | null): boolean {
  if (license?.state !== 'unregistered' || license.lastRenewalOk !== false) return false;
  return license.keySource !== 'none' && license.licenseServerUrl !== undefined;
}

export type KeyOrigin = 'environment' | 'settings' | 'none' | 'unknown';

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

export function keyErrorText(reason: string, error?: unknown): string {
  if ((error as { status?: unknown } | undefined)?.status === HTTP_FORBIDDEN) return KEY_FORBIDDEN;
  return KEY_ERRORS[reason] ?? KEY_FAILED;
}
