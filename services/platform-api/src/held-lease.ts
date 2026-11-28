/**
 * The held lease: the stored `response_jws`, verified for this instance whichever key it was
 * issued for. After a key change the earlier lease keeps counting until it expires, or until an
 * answer for the key in use replaces it (active) or deletes it (revoked/revoked); a rejection of
 * the new key, a network error or a bad answer never drops it, not even during a clock rollback
 * ({@link keptLease}). Its key_id is the one it was
 * SIGNED with: it is read from the payload only to tell the verifier what to expect, and the
 * signature check then proves it. The decoded display columns are never read.
 */
import { verifyLeaseToken, verifyStoredLease } from '@magnet/service-kit';
import type { LeaseClaims, VerifyLeaseOptions } from '@magnet/service-kit';

/** What a held lease is judged by. Times are epoch seconds. */
export interface HeldLeaseCheck {
  instanceId: string;
  nowSeconds: number;
  lastServerTimeSeconds: number | null;
}

/**
 * The key_id a token claims, unverified: only an expectation for the verifier, which refuses
 * the token unless the signature covers that same key_id.
 * @param token - a compact JWS.
 * @returns the claimed key_id, or undefined when the payload has none.
 */
function claimedKeyId(token: string): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as {
      lease?: { key_id?: unknown };
    };
    const keyId = payload.lease?.key_id;
    return typeof keyId === 'string' ? keyId : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The held lease, signature, kid, typ, headers, shape and instance_id verified; time not judged.
 * @param token - the stored response_jws.
 * @param instanceId - this server's instance_id.
 * @param options - test-only key map override.
 * @returns the lease claims, or null when no lease is held.
 */
export async function heldLeaseClaims(
  token: string | null | undefined,
  instanceId: string,
  options: VerifyLeaseOptions = {},
): Promise<LeaseClaims | null> {
  const keyId = token ? claimedKeyId(token) : undefined;
  if (!token || keyId === undefined) return null;
  const result = await verifyLeaseToken(token, { keyId, instanceId }, options);
  return result.ok && result.decision.status === 'active' ? result.decision.lease : null;
}

/**
 * The held lease that counts now: verified as {@link heldLeaseClaims}, not expired, and no clock
 * rollback against the stored last_server_time.
 * @param token - the stored response_jws.
 * @param check - instance_id and the clock.
 * @param options - test-only key map override.
 * @returns the lease (with `maxAccounts`), or null.
 */
export async function countingLease(
  token: string | null | undefined,
  check: HeldLeaseCheck,
  options: VerifyLeaseOptions = {},
): Promise<LeaseClaims | null> {
  const keyId = token ? claimedKeyId(token) : undefined;
  if (!token || keyId === undefined) return null;
  return verifyStoredLease(token, { ...check, keyId }, options);
}

/**
 * The stored lease a rejection or a failure must keep: authentic as {@link heldLeaseClaims} and
 * not expired. The clock rollback check is deliberately not applied, so a rolled-back clock (which
 * stops the lease counting) never deletes a lease that is still in date.
 * @param token - the stored response_jws.
 * @param instanceId - this server's instance_id.
 * @param nowSeconds - local time, epoch seconds.
 * @param options - test-only key map override.
 * @returns the lease, or null when none is worth keeping.
 */
export async function keptLease(
  token: string | null | undefined,
  instanceId: string,
  nowSeconds: number,
  options: VerifyLeaseOptions = {},
): Promise<LeaseClaims | null> {
  const lease = await heldLeaseClaims(token, instanceId, options);
  return lease !== null && nowSeconds < lease.expiresAt ? lease : null;
}
