import { createHash } from 'node:crypto';
import { compactVerify, decodeProtectedHeader, importJWK } from 'jose';
import type { JWK } from 'jose';
import { z } from 'zod';

/** `typ` header every lease answer must carry, so no other Ed25519 token can pass as one. */
export const LEASE_JWS_TYP = 'magnet-lease+jwt';

/** The only accepted JWS algorithm (Ed25519). */
const LEASE_JWS_ALG = 'EdDSA';

/** Prefix of every license key: `"mlk_" + base64url(32 random bytes)`. */
export const LICENSE_KEY_PREFIX = 'mlk_';

/** Longest license key accepted, in characters, after whitespace is removed. */
export const LICENSE_KEY_MAX_CHARS = 4096;

/** Length of a `key_id`: the first 16 characters of base64url(SHA-256(key)). */
export const LICENSE_KEY_ID_CHARS = 16;

/** How far, in seconds, local time may sit before the last server time before it counts as rolled back. */
export const CLOCK_ROLLBACK_TOLERANCE_SECONDS = 300;

/** Longest raw input looked at before whitespace is removed; bounds the work done on junk. */
const RAW_INPUT_MAX_CHARS = 8192;

/** Longest lease token looked at. A real answer is well under 1 KB. */
const LEASE_TOKEN_MAX_CHARS = 8192;

/** Header parameters that point at, or embed, a key. A lease answer never carries one of them. */
const FORBIDDEN_HEADER_PARAMS = ['jku', 'jwk', 'x5u', 'x5c', 'x5t', 'x5t#S256', 'crit', 'b64'];

const COMPACT_JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * Public keys that can verify a lease answer, by `kid` (the RFC 7638 thumbprint of the public
 * JWK). Compiled in; the only key source: a header, the environment, a request or a config file
 * can never add one. Holds the license server's public key; with no entry every answer is refused.
 * Add a new `kid` to rotate, and drop an old one to retire it.
 */
export const LICENSE_PUBLIC_KEYS: ReadonlyMap<string, JWK> = new Map([
  [
    '2bz_mhuQTYGxQbgIrvAsBCc7pAFbm5wP-yvGdgZNlVg',
    { kty: 'OKP', crv: 'Ed25519', x: 'hTUGsyTHNYkDL1F_Ak_8Lk-40IQxd049i9jZtP0atSc' },
  ],
]);

/** Reasons in a signed revoked answer, per the lease contract. */
export type LeaseReason = 'revoked' | 'unknown_key' | 'bound_elsewhere';

/** Verified `lease` claims of an active answer. Timestamps are epoch seconds (UTC). */
export interface LeaseClaims {
  keyId: string;
  instanceId: string;
  tier: string;
  /** The account cap this lease grants. */
  maxAccounts: number;
  issuedAt: number;
  expiresAt: number;
  serverTime: number;
}

/** A signature-verified, id-matched answer from the license server. */
export type LeaseDecision =
  | { status: 'active'; lease: LeaseClaims }
  | {
      status: 'revoked';
      reason: LeaseReason;
      keyId: string;
      instanceId: string;
      issuedAt: number;
      serverTime: number;
    };

/**
 * Why an answer was refused. Every reason means "ignore the answer": the caller treats it like a
 * network error and never as a revocation. `mismatch`: signed, but for another key_id or instance.
 */
export type LeaseTokenFailure =
  'malformed' | 'header' | 'unknown_kid' | 'signature' | 'payload' | 'mismatch';

/** Result of {@link verifyLeaseToken}. */
export type LeaseTokenResult =
  { ok: true; decision: LeaseDecision } | { ok: false; reason: LeaseTokenFailure };

/** The key_id and instance_id an answer must be for. */
export interface ExpectedLease {
  keyId: string;
  instanceId: string;
}

/**
 * Options for the verifiers. Production code passes none: the default is the compiled-in
 * {@link LICENSE_PUBLIC_KEYS}. Never fill this from the environment, a request or a config file an
 * admin can edit: whoever controls `publicKeys` can mint a lease that verifies.
 */
export interface VerifyLeaseOptions {
  /** Test-only override of the compiled-in public keys. Do not pass it in application code. */
  publicKeys?: ReadonlyMap<string, JWK>;
}

/** Result of {@link normalizeLicenseKey}: the key to send with its key_id, or why there is none. */
export type NormalizedLicenseKey =
  { ok: true; key: string; keyId: string } | { ok: false; reason: 'empty' | 'malformed_key' };

const keyIdSchema = z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${LICENSE_KEY_ID_CHARS}}$`));
const epochSchema = z.number().int().nonnegative();

const activeSchema = z
  .object({
    status: z.literal('active'),
    lease: z
      .object({
        key_id: keyIdSchema,
        instance_id: z.uuid(),
        tier: z.string().min(1),
        max_accounts: z.number().int().positive(),
        issued_at: epochSchema,
        expires_at: epochSchema,
        server_time: epochSchema,
      })
      .strict(),
  })
  .strict();

const revokedSchema = z
  .object({
    status: z.literal('revoked'),
    reason: z.enum(['revoked', 'unknown_key', 'bound_elsewhere']),
    key_id: keyIdSchema,
    instance_id: z.uuid(),
    issued_at: epochSchema,
    server_time: epochSchema,
  })
  .strict();

const payloadSchema = z.discriminatedUnion('status', [activeSchema, revokedSchema]);

/**
 * The contract's key_id: the first 16 characters of base64url(SHA-256(key)). The license server
 * computes it the same way over the key it receives, so pass the output of
 * {@link normalizeLicenseKey}, which is also what gets sent.
 * @param key - the normalised key, including the `mlk_` prefix.
 * @returns the 16-character key_id.
 */
export function computeKeyId(key: string): string {
  return createHash('sha256')
    .update(key, 'utf8')
    .digest('base64url')
    .slice(0, LICENSE_KEY_ID_CHARS);
}

/**
 * Normalise a license key: remove all whitespace (emails wrap lines, env files add a newline),
 * then require the `mlk_` prefix and at most {@link LICENSE_KEY_MAX_CHARS} characters. The type is
 * `unknown` on purpose: a non-string from env, JSON or an untyped caller is refused, never thrown.
 * @param raw - the key as pasted or read from the environment.
 * @returns the key and its key_id; `empty` when unset or blank; `malformed_key` otherwise.
 */
export function normalizeLicenseKey(raw: unknown): NormalizedLicenseKey {
  if (raw === undefined || raw === null) return { ok: false, reason: 'empty' };
  if (typeof raw !== 'string' || raw.length > RAW_INPUT_MAX_CHARS) {
    return { ok: false, reason: 'malformed_key' };
  }
  const key = raw.replace(/\s+/g, '');
  if (key === '') return { ok: false, reason: 'empty' };
  if (key.length > LICENSE_KEY_MAX_CHARS || !key.startsWith(LICENSE_KEY_PREFIX)) {
    return { ok: false, reason: 'malformed_key' };
  }
  return { ok: true, key, keyId: computeKeyId(key) };
}

type Failure = { ok: false; reason: LeaseTokenFailure };

const fail = (reason: LeaseTokenFailure): Failure => ({ ok: false, reason });

/**
 * Pin the header: EdDSA, the lease `typ`, no key-bearing parameter, a `kid` from the key map.
 * @param token - a compact JWS.
 * @param publicKeys - the key map.
 * @returns the public key to verify with, or the failure.
 */
function selectPublicKey(token: string, publicKeys: ReadonlyMap<string, JWK>): JWK | Failure {
  let header: ReturnType<typeof decodeProtectedHeader>;
  try {
    header = decodeProtectedHeader(token);
  } catch {
    return fail('malformed');
  }
  if (header.alg !== LEASE_JWS_ALG || header.typ !== LEASE_JWS_TYP) return fail('header');
  if (FORBIDDEN_HEADER_PARAMS.some((name) => name in header)) return fail('header');
  const jwk = typeof header.kid === 'string' ? publicKeys.get(header.kid) : undefined;
  return jwk ?? fail('unknown_kid');
}

/**
 * Check the signature and decode the payload.
 * @param token - a compact JWS.
 * @param jwk - the public key chosen by `kid`.
 * @returns the decoded JSON, or the failure.
 */
async function openPayload(token: string, jwk: JWK): Promise<{ json: unknown } | Failure> {
  let payload: Uint8Array;
  try {
    const publicKey = await importJWK(jwk, LEASE_JWS_ALG);
    ({ payload } = await compactVerify(token, publicKey, { algorithms: [LEASE_JWS_ALG] }));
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
 * Validate the payload shape, map it to camelCase and match it against the expected ids.
 * @param json - the decoded, signature-checked payload.
 * @param expected - the key_id and instance_id the answer must be for.
 * @returns the decision, or the failure.
 */
function readDecision(json: unknown, expected: ExpectedLease): LeaseTokenResult {
  const parsed = payloadSchema.safeParse(json);
  if (!parsed.success) return fail('payload');
  const p = parsed.data;
  const ids = p.status === 'active' ? p.lease : p;
  if (ids.key_id !== expected.keyId || ids.instance_id !== expected.instanceId) {
    return fail('mismatch');
  }
  if (p.status === 'revoked') {
    const { reason, key_id, instance_id, issued_at, server_time } = p;
    return {
      ok: true,
      decision: {
        status: 'revoked',
        reason,
        keyId: key_id,
        instanceId: instance_id,
        issuedAt: issued_at,
        serverTime: server_time,
      },
    };
  }
  return { ok: true, decision: { status: 'active', lease: toClaims(p.lease) } };
}

/**
 * Map the contract's snake_case lease to {@link LeaseClaims}.
 * @param l - the validated `lease` object.
 * @returns the claims.
 */
function toClaims(l: z.infer<typeof activeSchema>['lease']): LeaseClaims {
  return {
    keyId: l.key_id,
    instanceId: l.instance_id,
    tier: l.tier,
    maxAccounts: l.max_accounts,
    issuedAt: l.issued_at,
    expiresAt: l.expires_at,
    serverTime: l.server_time,
  };
}

/**
 * Verify a lease answer: alg pinned to EdDSA, `typ` magnet-lease+jwt, the key only from the
 * compiled-in map by `kid`, any header that names or embeds a key refused, the payload shape per
 * the lease contract, and key_id and instance_id equal to `expected`. Never throws. Used on a
 * fresh answer from the license server; time is not judged here (see {@link checkLeaseTime}).
 * A refused answer is ignored by the caller, never taken as a revocation.
 * @param token - the `response` field of the license server's answer, or a stored copy.
 * @param expected - the locally computed key_id and this server's instance_id.
 * @param options - test-only key map override.
 * @returns the verified decision, or the reason the answer is ignored.
 */
export async function verifyLeaseToken(
  token: unknown,
  expected: ExpectedLease,
  options: VerifyLeaseOptions = {},
): Promise<LeaseTokenResult> {
  if (
    typeof token !== 'string' ||
    token.length > LEASE_TOKEN_MAX_CHARS ||
    !COMPACT_JWS.test(token)
  ) {
    return fail('malformed');
  }
  const jwk = selectPublicKey(token, options.publicKeys ?? LICENSE_PUBLIC_KEYS);
  if ('reason' in jwk) return jwk;
  const opened = await openPayload(token, jwk);
  if ('reason' in opened) return opened;
  return readDecision(opened.json, expected);
}

/** Outcome of {@link checkLeaseTime}. */
export type LeaseTimeCheck = 'valid' | 'expired' | 'clock_rollback';

/**
 * Judge a verified lease against the clock. All times are epoch SECONDS. The clock counts as rolled
 * back when now is more than {@link CLOCK_ROLLBACK_TOLERANCE_SECONDS} before the stored last server
 * time. Only the value stored BEFORE this judgement counts: the lease's own signed `server_time` is
 * never compared with the local clock, so a fresh answer from a license server whose clock runs
 * ahead is not a rollback. The writer stores at most the local time (`lastServerTimeToStore`).
 * @param lease - the verified lease.
 * @param nowSeconds - local time.
 * @param lastServerTimeSeconds - the stored last_server_time, or null when none is stored.
 * @returns `clock_rollback`, else `expired` from expires_at on, else `valid`.
 */
export function checkLeaseTime(
  lease: LeaseClaims,
  nowSeconds: number,
  lastServerTimeSeconds: number | null,
): LeaseTimeCheck {
  if (
    lastServerTimeSeconds !== null &&
    nowSeconds < lastServerTimeSeconds - CLOCK_ROLLBACK_TOLERANCE_SECONDS
  ) {
    return 'clock_rollback';
  }
  return nowSeconds < lease.expiresAt ? 'valid' : 'expired';
}

/** What a stored lease must match, and the clock it is judged by (epoch seconds). */
export interface StoredLeaseCheck extends ExpectedLease {
  nowSeconds: number;
  lastServerTimeSeconds: number | null;
}

/**
 * Verify the STORED response_jws for a cap decision: the same checks as {@link verifyLeaseToken}
 * (signature, kid, typ, headers, shape, key_id and instance_id), plus an active status, not expired
 * and no clock rollback. Pure and uncached. The only way to get an account cap: the decoded
 * display columns are never a source.
 * @param token - the stored raw token; missing or empty means no lease.
 * @param check - expected ids and the clock.
 * @param options - test-only key map override.
 * @returns the verified lease (with `maxAccounts`), or null when there is no valid lease.
 */
export async function verifyStoredLease(
  token: unknown,
  check: StoredLeaseCheck,
  options: VerifyLeaseOptions = {},
): Promise<LeaseClaims | null> {
  const result = await verifyLeaseToken(token, check, options);
  if (!result.ok || result.decision.status !== 'active') return null;
  const { lease } = result.decision;
  return checkLeaseTime(lease, check.nowSeconds, check.lastServerTimeSeconds) === 'valid'
    ? lease
    : null;
}

/** What `/v1/me` reports as `license.state`. */
export type LicenseState = 'unregistered' | 'active' | 'expired' | 'revoked' | 'invalid';

/** Why the state is `invalid`. */
export type LicenseInvalidReason =
  'clock_rollback' | 'malformed_key' | 'unknown_key' | 'bound_elsewhere';

/** The license state. `lease` is present for `active` and `expired`, `reason` for `invalid`. */
export interface LicenseStatus {
  state: LicenseState;
  reason?: LicenseInvalidReason;
  lease?: LeaseClaims;
}

/** Inputs of {@link computeLicenseStatus}. Times are epoch seconds. */
export interface LicenseStatusInput {
  /** The configured key, from {@link normalizeLicenseKey}. */
  key: NormalizedLicenseKey;
  /** The held lease, verified by {@link verifyLeaseToken} (time not yet judged), or null. */
  lease: LeaseClaims | null;
  /** Reason of the latest verified revoked answer for this key, if any. */
  rejection?: LeaseReason | null;
  nowSeconds: number;
  lastServerTimeSeconds: number | null;
}

/**
 * Work out the license state. Pure: no clock, no I/O. In order: no key is `unregistered`; a
 * malformed key is `invalid`; a signed `revoked` answer is `revoked`; a held lease is `invalid`
 * on clock rollback and `active` while in date; an `unknown_key` or `bound_elsewhere` answer with
 * no valid lease is `invalid` with that reason; an out-of-date lease is `expired`; else
 * `unregistered`.
 * @param input - key, held lease, latest rejection and the clock.
 * @returns the state, with its reason or lease.
 */
export function computeLicenseStatus(input: LicenseStatusInput): LicenseStatus {
  const { key, lease, rejection } = input;
  if (!key.ok) {
    return key.reason === 'empty'
      ? { state: 'unregistered' }
      : { state: 'invalid', reason: key.reason };
  }
  if (rejection === 'revoked') return { state: 'revoked' };
  const time = lease ? checkLeaseTime(lease, input.nowSeconds, input.lastServerTimeSeconds) : null;
  if (time === 'clock_rollback') return { state: 'invalid', reason: 'clock_rollback' };
  if (lease && time === 'valid') return { state: 'active', lease };
  if (rejection) return { state: 'invalid', reason: rejection };
  return lease ? { state: 'expired', lease } : { state: 'unregistered' };
}
