import { describe, expect, it } from 'vitest';
import * as contracts from './index.js';
import {
  RESTORE_FELL_BACK_EVENT,
  RESTORE_FELL_BACK_REASONS,
  restoreFellBackSchema,
} from './restore-fell-back.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

describe('restore fell back contract', () => {
  const shared = { vm_id: ULID, reason: 'snapshot_rejected', kind: 'shared', agent_id: null };
  const parses = (over: Record<string, unknown>) =>
    restoreFellBackSchema.safeParse({ ...shared, ...over }).success;

  it('names the event type and exports it from the package index', () => {
    expect(RESTORE_FELL_BACK_EVENT).toBe('computer.restore_fell_back');
    expect(contracts.RESTORE_FELL_BACK_EVENT).toBe(RESTORE_FELL_BACK_EVENT);
  });

  it('accepts every reason, the routine identity renewal included', () => {
    expect(RESTORE_FELL_BACK_REASONS).toContain('identity_renewal');
    for (const reason of RESTORE_FELL_BACK_REASONS) expect(parses({ reason })).toBe(true);
  });

  it('accepts a shared VM without an agent and an isolated VM with one', () => {
    expect(parses({})).toBe(true);
    expect(parses({ kind: 'isolated', agent_id: ULID })).toBe(true);
  });

  it('rejects an isolated VM without an agent and a shared VM with one', () => {
    expect(parses({ kind: 'isolated', agent_id: null })).toBe(false);
    expect(parses({ kind: 'shared', agent_id: ULID })).toBe(false);
  });

  it('rejects an unknown reason or kind, a missing field and a bad id', () => {
    expect(parses({ reason: 'disk on fire' })).toBe(false);
    expect(parses({ kind: 'dedicated' })).toBe(false);
    expect(parses({ reason: undefined })).toBe(false);
    expect(parses({ kind: undefined })).toBe(false);
    expect(parses({ agent_id: undefined })).toBe(false);
    expect(parses({ vm_id: undefined })).toBe(false);
    expect(parses({ vm_id: 'nope' })).toBe(false);
    expect(parses({ kind: 'isolated', agent_id: 'nope' })).toBe(false);
  });

  it('drops a field outside the contract, so no message text is passed on', () => {
    expect(restoreFellBackSchema.parse({ ...shared, message: 'boom' })).toEqual(shared);
  });
});
