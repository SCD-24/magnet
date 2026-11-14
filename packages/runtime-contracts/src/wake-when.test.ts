import { describe, expect, it } from 'vitest';
import * as contracts from './index.js';
import { WAKE_FIRED_EVENT, WAKE_NOTE_MAX_LENGTH, wakeFiredSchema } from './wake-when.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const MAX_NOTE_LENGTH = 500;

describe('wake_when fired contracts', () => {
  const payload = {
    wakeId: ULID,
    vmId: ULID,
    agentId: ULID,
    taskId: ULID,
    kind: 'program',
    reason: 'condition',
    firedAt: 1_800_000_000,
    note: 'check the build output',
  };
  const parses = (over: Record<string, unknown>) =>
    wakeFiredSchema.safeParse({ ...payload, ...over }).success;

  it('names the event type and exports it and the schema from the package index', () => {
    expect(WAKE_FIRED_EVENT).toBe('computer.wake_fired');
    expect(WAKE_NOTE_MAX_LENGTH).toBe(MAX_NOTE_LENGTH);
    expect(contracts.WAKE_FIRED_EVENT).toBe(WAKE_FIRED_EVENT);
    expect(contracts.wakeFiredSchema).toBe(wakeFiredSchema);
  });

  it('accepts every kind and fired reason, and a note of exactly the maximum length', () => {
    expect(wakeFiredSchema.parse(JSON.parse(JSON.stringify(payload)))).toEqual(payload);
    for (const kind of ['timer', 'program']) expect(parses({ kind })).toBe(true);
    for (const reason of ['condition', 'timeout', 'vm_restarted']) {
      expect(parses({ reason })).toBe(true);
    }
    expect(parses({ note: 'n'.repeat(MAX_NOTE_LENGTH) })).toBe(true);
  });

  it('rejects cancelled, an unknown kind, a missing field, a bad id or time and an overlong note', () => {
    expect(parses({ reason: 'cancelled' })).toBe(false);
    expect(parses({ kind: 'command' })).toBe(false);
    for (const key of Object.keys(payload)) expect(parses({ [key]: undefined })).toBe(false);
    expect(parses({ wakeId: 'nope' })).toBe(false);
    expect(parses({ firedAt: 1.5 })).toBe(false);
    expect(parses({ firedAt: '1800000000' })).toBe(false);
    expect(parses({ note: 'n'.repeat(MAX_NOTE_LENGTH + 1) })).toBe(false);
  });
});
