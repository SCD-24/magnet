import { describe, expect, it } from 'vitest';
import * as contracts from './index.js';
import {
  KEEP_AWAKE_AUTO_RENEWED_EVENT,
  KEEP_AWAKE_CHECK_DUE_EVENT,
  keepAwakeAutoRenewedSchema,
  keepAwakeCheckDueSchema,
} from './keep-awake.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const MAX_NAME_LENGTH = 32;

describe('keep-awake check contracts', () => {
  const payload = {
    vm_id: ULID,
    agent_id: ULID,
    name: 'build-watcher',
    task_id: ULID,
    check_at: 1_800_000_000,
  };
  const parses = (over: Record<string, unknown>) =>
    keepAwakeCheckDueSchema.safeParse({ ...payload, ...over }).success;

  it('names the event type and exports it from the package index', () => {
    expect(KEEP_AWAKE_CHECK_DUE_EVENT).toBe('computer.keep_awake_check_due');
    expect(contracts.KEEP_AWAKE_CHECK_DUE_EVENT).toBe(KEEP_AWAKE_CHECK_DUE_EVENT);
  });

  it('accepts the contract payload, with a name of exactly the maximum length', () => {
    expect(keepAwakeCheckDueSchema.parse(JSON.parse(JSON.stringify(payload)))).toEqual(payload);
    expect(parses({ name: 'n'.repeat(MAX_NAME_LENGTH) })).toBe(true);
  });

  it('rejects a missing field, a wrong type, a bad id and an overlong or empty name', () => {
    for (const key of Object.keys(payload)) expect(parses({ [key]: undefined })).toBe(false);
    expect(parses({ check_at: '1800000000' })).toBe(false);
    expect(parses({ check_at: 1.5 })).toBe(false);
    expect(parses({ vm_id: 'nope' })).toBe(false);
    expect(parses({ name: 7 })).toBe(false);
    expect(parses({ name: '' })).toBe(false);
    expect(parses({ name: 'n'.repeat(MAX_NAME_LENGTH + 1) })).toBe(false);
  });
});

describe('keep-awake auto-renewed contract', () => {
  const payload = {
    vm_id: ULID,
    agent_id: ULID,
    name: 'build-watcher',
    task_id: ULID,
    previous_check_at: 1_800_000_000,
    check_at: 1_800_003_600,
    renewals: 1,
  };
  const parses = (over: Record<string, unknown>) =>
    keepAwakeAutoRenewedSchema.safeParse({ ...payload, ...over }).success;

  it('names the event type and exports it from the package index', () => {
    expect(KEEP_AWAKE_AUTO_RENEWED_EVENT).toBe('computer.keep_awake_auto_renewed');
    expect(contracts.KEEP_AWAKE_AUTO_RENEWED_EVENT).toBe(KEEP_AWAKE_AUTO_RENEWED_EVENT);
  });

  it('accepts the contract payload and rejects a missing field, a zero count or a bad id', () => {
    expect(keepAwakeAutoRenewedSchema.parse(JSON.parse(JSON.stringify(payload)))).toEqual(payload);
    for (const key of Object.keys(payload)) expect(parses({ [key]: undefined })).toBe(false);
    expect(parses({ renewals: 0 })).toBe(false);
    expect(parses({ check_at: 1.5 })).toBe(false);
    expect(parses({ vm_id: 'nope' })).toBe(false);
  });
});
