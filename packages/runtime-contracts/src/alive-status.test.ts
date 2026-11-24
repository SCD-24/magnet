import { describe, expect, it } from 'vitest';
import { aliveStatusSchema, RETRY_REASONS, type AliveStatus } from './index.js';

describe('alive status contracts', () => {
  const retrying = { kind: 'retrying', attempt: 2, maxAttempts: 6 };
  const slow = { kind: 'slow', waitingMs: 180_000 };

  it('accepts a retrying status with or without a next retry time or delay', () => {
    expect(aliveStatusSchema.parse(retrying)).toEqual(retrying);
    const withDelay = { ...retrying, delayMs: 5_000 };
    expect(aliveStatusSchema.parse(withDelay)).toEqual(withDelay);
    const withTime = { ...retrying, nextRetryAt: '2026-11-24T10:00:00.000Z' };
    const parsed: AliveStatus = aliveStatusSchema.parse(withTime);
    expect(parsed).toEqual(withTime);
  });

  it('accepts a slow status', () => {
    expect(aliveStatusSchema.parse(slow)).toEqual(slow);
    expect(aliveStatusSchema.parse({ ...slow, waitingMs: 0 })).toEqual({ ...slow, waitingMs: 0 });
  });

  it('rejects an unknown kind', () => {
    expect(aliveStatusSchema.safeParse({ ...slow, kind: 'failed' }).success).toBe(false);
    expect(aliveStatusSchema.safeParse({ kind: 'waiting', waitingMs: 1 }).success).toBe(false);
  });

  it('rejects missing and negative or fractional fields', () => {
    expect(aliveStatusSchema.safeParse({ kind: 'retrying', maxAttempts: 6 }).success).toBe(false);
    expect(aliveStatusSchema.safeParse({ kind: 'retrying', attempt: 2 }).success).toBe(false);
    expect(aliveStatusSchema.safeParse({ ...retrying, attempt: 0 }).success).toBe(false);
    expect(aliveStatusSchema.safeParse({ ...retrying, maxAttempts: 1.5 }).success).toBe(false);
    expect(aliveStatusSchema.safeParse({ ...retrying, delayMs: -1 }).success).toBe(false);
    expect(aliveStatusSchema.safeParse({ ...retrying, nextRetryAt: 'soon' }).success).toBe(false);
    expect(aliveStatusSchema.safeParse({ kind: 'slow' }).success).toBe(false);
    expect(aliveStatusSchema.safeParse({ ...slow, waitingMs: -5 }).success).toBe(false);
  });

  it('accepts every retry reason and an upstream status from 100 to 599', () => {
    for (const reason of RETRY_REASONS) {
      expect(aliveStatusSchema.parse({ ...retrying, reason })).toEqual({ ...retrying, reason });
    }
    expect(RETRY_REASONS).toEqual([
      'stalled',
      'unavailable',
      'rate_limited',
      'server_error',
      'other',
    ]);
    for (const upstreamStatus of [100, 429, 599]) {
      const status = { ...retrying, reason: 'rate_limited', upstreamStatus };
      expect(aliveStatusSchema.parse(status)).toEqual(status);
    }
  });

  it('rejects an unknown retry reason and an upstream status outside 100-599 or fractional', () => {
    expect(aliveStatusSchema.safeParse({ ...retrying, reason: 'overloaded' }).success).toBe(false);
    for (const upstreamStatus of [99, 600, 502.5, '502']) {
      expect(aliveStatusSchema.safeParse({ ...retrying, upstreamStatus }).success).toBe(false);
    }
  });
});
