import { describe, expect, it } from 'vitest';
import {
  STEP_MAX_ATTEMPTS,
  STEP_OTHER_FAILURE_MAX_ATTEMPTS,
  STEP_RETRY_BACKOFF_COEFFICIENT,
  STEP_RETRY_INITIAL_INTERVAL_MS,
  STEP_RETRY_MAXIMUM_INTERVAL_MS,
  STEP_RETRY_POLICY,
  TRANSIENT_MODEL_GATEWAY_CODES,
} from './index.js';

describe('step retry policy', () => {
  it('gives a transient provider failure more attempts than any other failure', () => {
    expect(STEP_OTHER_FAILURE_MAX_ATTEMPTS).toBe(3);
    expect(STEP_MAX_ATTEMPTS).toBeGreaterThan(STEP_OTHER_FAILURE_MAX_ATTEMPTS);
  });

  it('waits about 2.25 minutes in all between the attempts, with exponential backoff', () => {
    let wait = 0;
    let delay = STEP_RETRY_INITIAL_INTERVAL_MS;
    for (let retry = 1; retry < STEP_MAX_ATTEMPTS; retry++) {
      wait += Math.min(delay, STEP_RETRY_MAXIMUM_INTERVAL_MS);
      delay *= STEP_RETRY_BACKOFF_COEFFICIENT;
    }
    // 5 + 10 + 20 + 40 + 60 s.
    expect(wait).toBe(135_000);
  });

  it('is the Temporal retry policy built from these constants', () => {
    expect(STEP_RETRY_POLICY).toEqual({
      maximumAttempts: 6,
      initialInterval: 5_000,
      backoffCoefficient: 2,
      maximumInterval: 60_000,
    });
  });

  it('treats only outage, rate-limit and timeout codes as transient', () => {
    expect([...TRANSIENT_MODEL_GATEWAY_CODES].sort()).toEqual([
      'DeadlineExceeded',
      'ResourceExhausted',
      'Unavailable',
    ]);
    for (const code of ['Unauthenticated', 'InvalidArgument', 'FailedPrecondition', 'Internal']) {
      expect(TRANSIENT_MODEL_GATEWAY_CODES.has(code)).toBe(false);
    }
  });
});
