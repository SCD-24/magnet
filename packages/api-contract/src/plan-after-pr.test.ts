import { describe, expect, it } from 'vitest';
import {
  FOLLOW_UP_DAYS_DEFAULT,
  FOLLOW_UP_DAYS_MAX,
  FOLLOW_UP_EVERY_MINUTES,
  PLAN_CI_STATES,
  PLAN_PR_STATES,
  PLAN_PR_SUMMARY_MAX,
} from './plan-after-pr.js';
import * as plan from './plan.js';

describe('post-pull-request vocabulary', () => {
  it('lists the pull-request and check states', () => {
    expect(PLAN_PR_STATES).toEqual(['open', 'merged', 'closed']);
    expect(PLAN_CI_STATES).toEqual(['pending', 'passed', 'failed', 'none']);
  });

  it('holds unique values in each list', () => {
    for (const values of [PLAN_PR_STATES, PLAN_CI_STATES]) {
      expect(new Set(values).size).toBe(values.length);
    }
  });

  it('sets the summary and follow-up limits', () => {
    expect(PLAN_PR_SUMMARY_MAX).toBe(2000);
    expect(FOLLOW_UP_DAYS_DEFAULT).toBe(7);
    expect(FOLLOW_UP_DAYS_MAX).toBe(30);
    expect(FOLLOW_UP_EVERY_MINUTES).toBe(30);
    expect(FOLLOW_UP_DAYS_DEFAULT).toBeLessThanOrEqual(FOLLOW_UP_DAYS_MAX);
  });

  it('is re-exported by plan.ts', () => {
    expect(plan.PLAN_PR_STATES).toBe(PLAN_PR_STATES);
    expect(plan.FOLLOW_UP_EVERY_MINUTES).toBe(FOLLOW_UP_EVERY_MINUTES);
  });
});
