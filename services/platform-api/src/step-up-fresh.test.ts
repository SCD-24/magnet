import { describe, expect, it } from 'vitest';
import {
  hasFreshStepUp,
  STEP_UP_ACR,
  STEP_UP_MAX_AGE_SECS,
  STEP_UP_MAX_SKEW_SECS,
} from './channels.js';

const NOW = 1_700_000_000;
const at = (authTime: number | undefined, acr: string | undefined = STEP_UP_ACR) => ({
  acr,
  authTime,
});

describe('hasFreshStepUp', () => {
  it('mirrors the policy-guard default of 300 s', () => {
    expect(STEP_UP_MAX_AGE_SECS).toBe(300);
  });

  it('accepts a step-up acr with a recent auth_time', () => {
    expect(hasFreshStepUp(at(NOW), NOW)).toBe(true);
    expect(hasFreshStepUp(at(NOW - 10), NOW)).toBe(true);
  });

  it('refuses a wrong or missing acr even when auth_time is fresh', () => {
    expect(hasFreshStepUp(at(NOW, 'pwd'), NOW)).toBe(false);
    expect(hasFreshStepUp({ authTime: NOW }, NOW)).toBe(false);
  });

  it('refuses a missing or non-finite auth_time', () => {
    expect(hasFreshStepUp(at(undefined), NOW)).toBe(false);
    expect(hasFreshStepUp(at(Number.NaN), NOW)).toBe(false);
    expect(hasFreshStepUp(at(Number.NEGATIVE_INFINITY), NOW)).toBe(false);
    expect(hasFreshStepUp(at(NOW), Number.NaN)).toBe(false);
  });

  it('accepts exactly the max age and refuses one second more', () => {
    expect(hasFreshStepUp(at(NOW - STEP_UP_MAX_AGE_SECS), NOW)).toBe(true);
    expect(hasFreshStepUp(at(NOW - STEP_UP_MAX_AGE_SECS - 1), NOW)).toBe(false);
  });

  it('honours a custom max age', () => {
    expect(hasFreshStepUp(at(NOW - 61), NOW, 60)).toBe(false);
    expect(hasFreshStepUp(at(NOW - 60), NOW, 60)).toBe(true);
  });

  it('tolerates small clock skew but refuses an auth_time far in the future', () => {
    expect(hasFreshStepUp(at(NOW + STEP_UP_MAX_SKEW_SECS), NOW)).toBe(true);
    expect(hasFreshStepUp(at(NOW + STEP_UP_MAX_SKEW_SECS + 1), NOW)).toBe(false);
  });
});
