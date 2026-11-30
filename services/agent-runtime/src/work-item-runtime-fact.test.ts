import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { recordRuntimeFact } from './work-item-runtime-fact.js';

const wake = {
  row: { user_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV' },
  payload: { itemId: 'i1', rev: 2 },
  recipientAgentId: 'a1',
};

describe('recordRuntimeFact', () => {
  it('logs a failure with the code and the SQLSTATE only, never the error text, and does not throw', async () => {
    const warn = vi.fn();
    const failure = Object.assign(new Error('secret title of an item'), { code: '42501' });
    const pool = { connect: () => Promise.reject(failure) } as unknown as pg.Pool;
    await expect(
      recordRuntimeFact({ pool, logger: { warn } }, wake, 'wake_coalesced'),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    const [obj] = warn.mock.calls[0] as [object];
    expect(obj).toEqual({
      event: 'work_item_wake.runtime_fact_failed',
      code: 'wake_coalesced',
      sqlstate: '42501',
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });
});
