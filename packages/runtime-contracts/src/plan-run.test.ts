import { describe, expect, it } from 'vitest';

import {
  isPlanRunCall,
  PLAN_RESOLVE_MAX_MINUTES,
  PLAN_RUN_ACTIVITY,
  PLAN_RUN_ATTEMPTS,
  PLAN_RUN_FAIL_ACTIVITY,
  PLAN_RUN_FAIL_ATTEMPTS,
  PLAN_RUN_FAIL_START_TO_CLOSE_SECONDS,
  PLAN_RUN_FAILED_TEXT,
  PLAN_RUN_HEARTBEAT_SECONDS,
  PLAN_RUN_MAX_MINUTES_LIMIT,
  PLAN_RUN_START_TO_CLOSE_MINUTES,
  PLAN_RUN_TICK_SECONDS,
  PLAN_RUN_UNTRUSTED_TAINT,
} from './index.js';
import type { SpawnCall } from './sub-agent-activities.js';

const base: SpawnCall = { toolUseId: 'tu1', requestId: '01HZZZZZZZZZZZZZZZZZZZZZZZ', input: {} };

describe('isPlanRunCall', () => {
  it('is true for a call with planRun alone', () => {
    expect(isPlanRunCall({ ...base, planRun: { runId: 'r1' } })).toBe(true);
  });

  it('is false when the call also carries review', () => {
    expect(isPlanRunCall({ ...base, planRun: { runId: 'r1' }, review: { reviewId: 'v1' } })).toBe(
      false,
    );
  });

  it('is false for a review call and for a call with neither mark', () => {
    expect(isPlanRunCall({ ...base, review: { reviewId: 'v1' } })).toBe(false);
    expect(isPlanRunCall(base)).toBe(false);
  });
});

describe('plan run constants', () => {
  it('names the activities and the untrusted taint', () => {
    expect(PLAN_RUN_ACTIVITY).toBe('runPlanRun');
    expect(PLAN_RUN_FAIL_ACTIVITY).toBe('failPlanRun');
    expect(PLAN_RUN_UNTRUSTED_TAINT).toBe('web');
    expect(PLAN_RUN_FAILED_TEXT.length).toBeGreaterThan(0);
  });

  it('keeps every timing and attempt count positive', () => {
    for (const n of [
      PLAN_RUN_START_TO_CLOSE_MINUTES,
      PLAN_RUN_HEARTBEAT_SECONDS,
      PLAN_RUN_ATTEMPTS,
      PLAN_RUN_TICK_SECONDS,
      PLAN_RUN_MAX_MINUTES_LIMIT,
      PLAN_RESOLVE_MAX_MINUTES,
      PLAN_RUN_FAIL_START_TO_CLOSE_SECONDS,
      PLAN_RUN_FAIL_ATTEMPTS,
    ]) {
      expect(n).toBeGreaterThan(0);
    }
  });

  it('heartbeats well inside the start-to-close time', () => {
    expect(PLAN_RUN_HEARTBEAT_SECONDS).toBeLessThan(PLAN_RUN_START_TO_CLOSE_MINUTES * 60);
  });

  it('fits three ticks inside the heartbeat timeout', () => {
    expect(PLAN_RUN_TICK_SECONDS * 3).toBeLessThanOrEqual(PLAN_RUN_HEARTBEAT_SECONDS);
  });

  it('never lets the run budget exceed the activity limit', () => {
    expect(PLAN_RUN_MAX_MINUTES_LIMIT).toBe(PLAN_RUN_START_TO_CLOSE_MINUTES);
  });
});
