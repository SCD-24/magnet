import { compactVerify, decodeProtectedHeader, importJWK } from 'jose';
import type { JWK } from 'jose';
import { z } from 'zod';

/** `typ` header every license key must carry, so no other Ed25519 token we sign can pass as one. */
export const LICENSE_KEY_TYP = 'magnet-license+jwt';

/** Longest license key accepted, in characters, after whitespace is removed (about 4 KB). */
export const LICENSE_KEY_MAX_CHARS = 4096;

/** Longest raw input looked at before whitespace is removed; bounds the work done on junk. */
const RAW_INPUT_MAX_CHARS = 8192;

/** Header parameters that point at, or embed, a key. A license key never carries one of them. */
const FORBIDDEN_HEADER_PARAMS = ['jku', 'jwk', 'x5u', 'x5c', 'x5t', 'x5t#S256', 'crit', 'b64'];

const COMPACT_JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * Public keys that can verify a license key, by `kid`. The map is the only key source: a header
 * can never add one. Empty until the owner publishes the first public key; with no entry every key
 * is refused. Add a new `kid` to rotate, and drop an old one to retire it.
 */
export const LICENSE_PUBLIC_KEYS: ReadonlyMap<string, JWK> = new Map();

/** `key_id` values that were withdrawn (refund, key posted in public). Offline revocation, no network. */
export const LICENSE_REVOKED_KEY_IDS: ReadonlySet<string> = new Set();

/** Why a key was refused. Callers show every reason except `empty` as `invalid` status. */
export type LicenseKeyFailure =
  /** Nothing to check: unset, empty or only whitespace. The caller treats this as no key. */
  | 'empty'
  /** Over {@link LICENSE_KEY_MAX_CHARS}. */
  | 'too_large'
  /** Not a compact JWS, or the header or payload is not JSON. */
  | 'malformed'
  /** Wrong `alg` or `typ`, or a header parameter that points at a key. */
  | 'header'
  /** `kid` missing or not in the embedded key map. */
  | 'unknown_kid'
  /** The signature does not match. */
  | 'signature'
  /** Signed correctly but the claims are missing or wrong. */
  | 'claims'
  /** Signed correctly but the `key_id` was withdrawn. */
  | 'revoked';

/** Verified license claims. Timestamps are epoch seconds (UTC). */
export interface LicenseClaims {
  keyId: string;
  /** Organisation name shown in the UI. */
  holder: string;
  tier: 'free' | 'evaluation' | 'paid';
  /** Account band; null means none. Not enforced and not used before phase 2. */
  maxAccounts: number | null;
  issuedAt: number;
  expiresAt: number;
  /** True for a key that turns usage reporting off. Not used before phase 2. */
  offline: boolean;
}

/** Result of {@link verifyLicenseKey}. */
export type LicenseKeyResult =
  { ok: true; claims: LicenseClaims } | { ok: false; reason: LicenseKeyFailure; keyId?: string };

/** Days an expired key stays in `grace`, and days an unregistered server stays in `trial`. */
export const LICENSE_GRACE_DAYS = 30;
export const LICENSE_TRIAL_DAYS = 30;

const SECONDS_PER_DAY = 86_400;

/** What `/v1/me` reports as `license.state`. `trial` is the sixth state (decision D2 on #977). */
export type LicenseState = 'trial' | 'unregistered' | 'valid' | 'grace' | 'expired' | 'invalid';

/** Status computed from a key check, the clock and the first start. Timestamps are epoch seconds. */
export interface LicenseStatus {
  state: LicenseState;
  /** Present for `valid`, `grace` and `expired`. */
  claims?: LicenseClaims;
  /** Present for `trial`: first start plus {@link LICENSE_TRIAL_DAYS}. */
  trialEndsAt?: number;
  /** Present for `grace`: expiry plus {@link LICENSE_GRACE_DAYS}. */
  graceEndsAt?: number;
}

/**
 * Options for {@link verifyLicenseKey}. Production code passes none: the defaults are the embedded
 * {@link LICENSE_PUBLIC_KEYS} and {@link LICENSE_REVOKED_KEY_IDS}. Never fill these from the
 * environment, a request or a config file an admin can edit: whoever controls `publicKeys` can
 * mint a key that verifies.
 */
export interface VerifyLicenseKeyOptions {
  /** Test-only override of the embedded public keys. Do not pass it in application code. */
  publicKeys?: ReadonlyMap<string, JWK>;
  /** Override of the embedded withdrawn `key_id` list; used by tests. */
  revokedKeyIds?: ReadonlySet<string>;
}

const MAX_KEY_ID_CHARS = 128;
const MAX_HOLDER_CHARS = 200;

const claimsSchema = z.object({
  key_id: z.string().min(1).max(MAX_KEY_ID_CHARS),
  holder: z.string().min(1).max(MAX_HOLDER_CHARS),
  tier: z.enum(['free', 'evaluation', 'paid']),
  max_accounts: z.number().int().positive().nullable(),
  issued_at: z.number().int().nonnegative(),
  expires_at: z.number().int().nonnegative(),
  offline: z.boolean(),
});

/**
 * Remove all whitespace. Emails wrap long lines and env files add a trailing newline; a compact
 * JWS has no whitespace of its own.
 * @param raw - the key as pasted or read from the environment.
 * @returns the key without whitespace.
 */
export function normalizeLicenseKey(raw: string): string {
  return raw.replace(/\s+/g, '');
}

type Failure = { ok: false; reason: LicenseKeyFailure; keyId?: string };

const fail = (reason: LicenseKeyFailure): Failure => ({ ok: false, reason });

/**
 * Size, whitespace and shape checks, before any parsing. The type is `unknown` on purpose: the
 * value can come from an env var, JSON or an untyped caller, and a non-string must be refused, not
 * throw in `normalizeLicenseKey`.
 * @param raw - the key as given.
 * @returns the normalised key, or the failure: unset (`undefined`, `null`) is `empty`, any other
 *   non-string is `malformed`.
 */
function readKey(raw: unknown): string | Failure {
  if (raw === undefined || raw === null) return fail('empty');
  if (typeof raw !== 'string') return fail('malformed');
  const input = raw;
  if (input.length > RAW_INPUT_MAX_CHARS) return fail('too_large');
  const key = normalizeLicenseKey(input);
  if (key === '') return fail('empty');
  if (key.length > LICENSE_KEY_MAX_CHARS) return fail('too_large');
  return COMPACT_JWS.test(key) ? key : fail('malformed');
}

/**
 * Pin the header: EdDSA, our `typ`, no key-bearing parameter, and a `kid` from the embedded map.
 * @param key - the normalised key.
 * @param publicKeys - the key map.
 * @returns the public key to verify with, or the failure.
 */
function selectPublicKey(key: string, publicKeys: ReadonlyMap<string, JWK>): JWK | Failure {
  let header: ReturnType<typeof decodeProtectedHeader>;
  try {
    header = decodeProtectedHeader(key);
  } catch {
    return fail('malformed');
  }
  if (header.alg !== 'EdDSA' || header.typ !== LICENSE_KEY_TYP) return fail('header');
  if (FORBIDDEN_HEADER_PARAMS.some((name) => name in header)) return fail('header');
  const jwk = typeof header.kid === 'string' ? publicKeys.get(header.kid) : undefined;
  return jwk ?? fail('unknown_kid');
}

/**
 * Check the signature and decode the payload.
 * @param key - the normalised key.
 * @param jwk - the public key chosen by `kid`.
 * @returns the decoded JSON, or the failure.
 */
async function openPayload(key: string, jwk: JWK): Promise<{ json: unknown } | Failure> {
  let payload: Uint8Array;
  try {
    const publicKey = await importJWK(jwk, 'EdDSA');
    ({ payload } = await compactVerify(key, publicKey, { algorithms: ['EdDSA'] }));
  } catch {
    return fail('signature');
  }
  try {
    return { json: JSON.parse(new TextDecoder().decode(payload)) };
  } catch {
    return fail('malformed');
  }
}

/**
 * Check a license key offline. It never makes a network call, never throws, and never blocks
 * anything: the caller turns a failure into the `invalid` status and carries on.
 *
 * The algorithm is pinned to EdDSA, the key comes only from the embedded map by `kid`, and a
 * header that names or embeds a key (`jku`, `jwk`, `x5u`, `x5c`, `x5t`, `x5t#S256`, `crit`, `b64`) is refused. Expiry is not
 * judged here: the caller works out `valid`, `grace` and `expired` from `expiresAt`.
 * @param raw - the key as pasted or read from `MAGNET_LICENSE_KEY`.
 * @param options - test or rotation overrides for the key map and the revoked list.
 * @returns the claims, or the reason the key was refused.
 */
export async function verifyLicenseKey(
  raw: string | undefined,
  options: VerifyLicenseKeyOptions = {},
): Promise<LicenseKeyResult> {
  const key = readKey(raw);
  if (typeof key !== 'string') return key;
  const jwk = selectPublicKey(key, options.publicKeys ?? LICENSE_PUBLIC_KEYS);
  if ('reason' in jwk) return jwk;
  const opened = await openPayload(key, jwk);
  if ('reason' in opened) return opened;
  return readClaims(opened.json, options.revokedKeyIds ?? LICENSE_REVOKED_KEY_IDS);
}

/**
 * Validate the payload and check the withdrawn list.
 * @param json - the decoded payload.
 * @param revoked - withdrawn `key_id` values.
 * @returns the claims, or the failure.
 */
function readClaims(json: unknown, revoked: ReadonlySet<string>): LicenseKeyResult {
  const parsed = claimsSchema.safeParse(json);
  if (!parsed.success || parsed.data.expires_at <= parsed.data.issued_at) return fail('claims');
  const c = parsed.data;
  if (revoked.has(c.key_id)) return { ok: false, reason: 'revoked', keyId: c.key_id };
  return {
    ok: true,
    claims: {
      keyId: c.key_id,
      holder: c.holder,
      tier: c.tier,
      maxAccounts: c.max_accounts,
      issuedAt: c.issued_at,
      expiresAt: c.expires_at,
      offline: c.offline,
    },
  };
}

/**
 * Work out the license state. Pure: no clock, no I/O. A missing key is `trial` for 30 days after
 * the first start and `unregistered` after that. A key that is present but refused is `invalid`,
 * also during the trial, because the admin set it and it does not work. A valid signature is
 * `valid` until `expiresAt`, `grace` for 30 days after, then `expired`.
 *
 * All times are Unix epoch SECONDS (UTC), the same unit as the key's `issued_at` and `expires_at`.
 * They are not milliseconds: pass `Math.floor(Date.now() / 1000)`, not `Date.now()`. A
 * `firstStartedAtSeconds` later than `nowSeconds` (clock set back, bad row) is clamped to
 * `nowSeconds`, so the trial can never run longer than {@link LICENSE_TRIAL_DAYS} from now.
 * @param result - the outcome of {@link verifyLicenseKey}.
 * @param nowSeconds - the current time, in epoch seconds.
 * @param firstStartedAtSeconds - when this server first started, in epoch seconds.
 * @returns the state and the dates the UI needs.
 */
export function computeLicenseStatus(
  result: LicenseKeyResult,
  nowSeconds: number,
  firstStartedAtSeconds: number,
): LicenseStatus {
  if (!result.ok) {
    if (result.reason !== 'empty') return { state: 'invalid' };
    const firstStarted = Math.min(firstStartedAtSeconds, nowSeconds);
    const trialEndsAt = firstStarted + LICENSE_TRIAL_DAYS * SECONDS_PER_DAY;
    return nowSeconds < trialEndsAt ? { state: 'trial', trialEndsAt } : { state: 'unregistered' };
  }
  const { claims } = result;
  if (nowSeconds < claims.expiresAt) return { state: 'valid', claims };
  const graceEndsAt = claims.expiresAt + LICENSE_GRACE_DAYS * SECONDS_PER_DAY;
  if (nowSeconds < graceEndsAt) return { state: 'grace', claims, graceEndsAt };
  return { state: 'expired', claims };
}
