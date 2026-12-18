import { describe, expect, it } from 'vitest';
import * as contracts from './index.js';
import {
  RESTORE_FELL_BACK_EVENT,
  RESTORE_FELL_BACK_REASONS,
  restoreFellBackSchema,
} from './restore-fell-back.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

describe('restore fell back contract', () => {
  const parses = (over: Record<string, unknown>) =>
    restoreFellBackSchema.safeParse({ vm_id: ULID, reason: 'snapshot_rejected', ...over }).success;

  it('names the event type and exports it from the package index', () => {
    expect(RESTORE_FELL_BACK_EVENT).toBe('computer.restore_fell_back');
    expect(contracts.RESTORE_FELL_BACK_EVENT).toBe(RESTORE_FELL_BACK_EVENT);
  });

  it('accepts every fallback reason', () => {
    for (const reason of RESTORE_FELL_BACK_REASONS) expect(parses({ reason })).toBe(true);
  });

  it('rejects the routine renewal, an unknown reason, a missing field and a bad id', () => {
    expect(parses({ reason: 'identity_renewal' })).toBe(false);
    expect(parses({ reason: 'disk on fire' })).toBe(false);
    expect(parses({ reason: undefined })).toBe(false);
    expect(parses({ vm_id: undefined })).toBe(false);
    expect(parses({ vm_id: 'nope' })).toBe(false);
  });
});
