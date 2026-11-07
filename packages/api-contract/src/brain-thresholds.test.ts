import { describe, expect, it } from 'vitest';
import {
  BrainThreshold,
  BrainThresholdChange,
  BrainThresholdChanges,
  BrainThresholdList,
  BrainThresholdLockRequest,
} from './brain-thresholds.js';

const threshold = {
  name: 'minLessonScore',
  value: 0.6,
  floor: 0.3,
  ceiling: 0.9,
  locked: false,
  default_value: 0.5,
  reason: 'default',
  updated_at: null,
};
const change = {
  id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
  name: 'minLessonScore',
  old_value: 0.5,
  new_value: 0.6,
  reason: 'tuned up',
  kind: 'tuned',
  at: '2026-11-06T09:30:00Z',
};

describe('brain threshold schemas', () => {
  it('accepts a threshold with and without an update time', () => {
    expect(BrainThreshold.parse(threshold)).toEqual(threshold);
    const stamped = { ...threshold, updated_at: '2026-11-06T09:30:00Z' };
    expect(BrainThreshold.parse(stamped)).toEqual(stamped);
  });

  it('rejects a threshold with a missing key or a non-finite value', () => {
    expect(BrainThreshold.safeParse({ ...threshold, locked: undefined }).success).toBe(false);
    expect(BrainThreshold.safeParse({ ...threshold, value: Number.NaN }).success).toBe(false);
    expect(BrainThreshold.safeParse({ ...threshold, updated_at: 'yesterday' }).success).toBe(false);
  });

  it('wraps thresholds and changes in lists', () => {
    expect(BrainThresholdList.parse({ thresholds: [threshold] }).thresholds).toHaveLength(1);
    expect(BrainThresholdChange.parse(change)).toEqual(change);
    expect(BrainThresholdChanges.parse({ changes: [change] }).changes).toHaveLength(1);
    expect(BrainThresholdChanges.safeParse({ changes: [{ ...change, kind: 3 }] }).success).toBe(
      false,
    );
  });

  it('takes an optional finite value in a strict lock request', () => {
    expect(BrainThresholdLockRequest.parse({})).toEqual({});
    expect(BrainThresholdLockRequest.parse({ value: 0.7 })).toEqual({ value: 0.7 });
    for (const bad of [{ value: '0.7' }, { value: Number.POSITIVE_INFINITY }, { userId: 'x' }]) {
      expect(BrainThresholdLockRequest.safeParse(bad).success).toBe(false);
    }
  });
});
