import { describe, expect, it } from 'vitest';
import { TASK_CANCEL_MAX_TASKS } from '@magnet/runtime-contracts';
import { CancelTasksRequest, CancelTasksResponse } from './task-cancel.js';

describe('cancel tasks HTTP schemas', () => {
  const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const ids = (n: number): string[] => Array.from({ length: n }, () => ULID);
  const ok = (body: unknown): boolean => CancelTasksRequest.safeParse(body).success;

  it('parses one to TASK_CANCEL_MAX_TASKS task ids and echoes them in the response', () => {
    expect(ok({ task_ids: ids(1) })).toBe(true);
    expect(ok({ task_ids: ids(TASK_CANCEL_MAX_TASKS) })).toBe(true);
    expect(CancelTasksResponse.parse({ task_ids: [ULID] })).toEqual({ task_ids: [ULID] });
  });

  it('rejects no ids, too many ids, a non-ULID id and unknown keys', () => {
    expect(ok({ task_ids: [] })).toBe(false);
    expect(ok({ task_ids: ids(TASK_CANCEL_MAX_TASKS + 1) })).toBe(false);
    expect(ok({ task_ids: ['nope'] })).toBe(false);
    expect(ok({ task_ids: [ULID], reason: 'user' })).toBe(false);
    expect(ok({})).toBe(false);
  });
});
