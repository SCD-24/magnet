import { verifyLeaseToken, verifyStoredLease } from '@magnet/service-kit';
import type { LeaseClaims, VerifyLeaseOptions } from '@magnet/service-kit';

export interface HeldLeaseCheck {
  instanceId: string;
  nowSeconds: number;
  lastServerTimeSeconds: number | null;
}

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

export async function countingLease(
  token: string | null | undefined,
  check: HeldLeaseCheck,
  options: VerifyLeaseOptions = {},
): Promise<LeaseClaims | null> {
  const keyId = token ? claimedKeyId(token) : undefined;
  if (!token || keyId === undefined) return null;
  return verifyStoredLease(token, { ...check, keyId }, options);
}

export async function keptLease(
  token: string | null | undefined,
  instanceId: string,
  nowSeconds: number,
  options: VerifyLeaseOptions = {},
): Promise<LeaseClaims | null> {
  const lease = await heldLeaseClaims(token, instanceId, options);
  return lease !== null && nowSeconds < lease.expiresAt ? lease : null;
}
