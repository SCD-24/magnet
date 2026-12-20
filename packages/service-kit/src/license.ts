import { createHash } from 'node:crypto';
import { compactVerify, decodeProtectedHeader, importJWK } from 'jose';
import type { JWK } from 'jose';
import { z } from 'zod';

export const LEASE_JWS_TYP = 'magnet-lease+jwt';

const LEASE_JWS_ALG = 'EdDSA';

export const LICENSE_KEY_PREFIX = 'mlk_';

export const LICENSE_KEY_MAX_CHARS = 4096;

export const LICENSE_KEY_ID_CHARS = 16;

export const CLOCK_ROLLBACK_TOLERANCE_SECONDS = 300;

const RAW_INPUT_MAX_CHARS = 8192;

const LEASE_TOKEN_MAX_CHARS = 8192;

const FORBIDDEN_HEADER_PARAMS = ['jku', 'jwk', 'x5u', 'x5c', 'x5t', 'x5t#S256', 'crit', 'b64'];

const COMPACT_JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export const LICENSE_PUBLIC_KEYS: ReadonlyMap<string, JWK> = new Map([
  [
    '2bz_mhuQTYGxQbgIrvAsBCc7pAFbm5wP-yvGdgZNlVg',
    { kty: 'OKP', crv: 'Ed25519', x: 'hTUGsyTHNYkDL1F_Ak_8Lk-40IQxd049i9jZtP0atSc' },
  ],
]);

export type LeaseReason = 'revoked' | 'unknown_key' | 'bound_elsewhere';

export interface LeaseClaims {
  keyId: string;
  instanceId: string;
  tier: string;
  maxAccounts: number;
  issuedAt: number;
  expiresAt: number;
  serverTime: number;
}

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

export type LeaseTokenFailure =
  'malformed' | 'header' | 'unknown_kid' | 'signature' | 'payload' | 'mismatch';

export type LeaseTokenResult =
  { ok: true; decision: LeaseDecision } | { ok: false; reason: LeaseTokenFailure };

export interface ExpectedLease {
  keyId: string;
  instanceId: string;
}

export interface VerifyLeaseOptions {
  publicKeys?: ReadonlyMap<string, JWK>;
}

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

export function computeKeyId(key: string): string {
  return createHash('sha256')
    .update(key, 'utf8')
    .digest('base64url')
    .slice(0, LICENSE_KEY_ID_CHARS);
}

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

export type LeaseTimeCheck = 'valid' | 'expired' | 'clock_rollback';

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

export interface StoredLeaseCheck extends ExpectedLease {
  nowSeconds: number;
  lastServerTimeSeconds: number | null;
}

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

export type LicenseState = 'unregistered' | 'active' | 'expired' | 'revoked' | 'invalid';

export type LicenseInvalidReason =
  'clock_rollback' | 'malformed_key' | 'unknown_key' | 'bound_elsewhere';

export interface LicenseStatus {
  state: LicenseState;
  reason?: LicenseInvalidReason;
  lease?: LeaseClaims;
}

export interface LicenseStatusInput {
  key: NormalizedLicenseKey;
  lease: LeaseClaims | null;
  rejection?: LeaseReason | null;
  nowSeconds: number;
  lastServerTimeSeconds: number | null;
}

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
