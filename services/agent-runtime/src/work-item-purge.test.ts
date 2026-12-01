import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: string[] = [];
let batchSizes: number[] = [];
let failAt = -1;

vi.mock('@magnet/db', () => ({
  withUserContext: async (
    _pool: unknown,
    userId: string,
    fn: (c: { query: () => Promise<{ rows: { purged: number }[] }> }) => Promise<number>,
  ): Promise<number> => {
    calls.push(userId);
    const index = calls.length - 1;
    return fn({
      query: async () => {
        if (index === failAt) throw Object.assign(new Error('boom'), { code: '57014' });
        return { rows: [{ purged: batchSizes[index] ?? 0 }] };
      },
    });
  },
}));

const { MAX_BATCHES_PER_USER, PURGE_BATCH, purgeDoneWorkItems } =
  await import('./work-item-purge.js');

const USER = '01J0000000000000000000000A';
const logger = {
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

/** A pool whose lister names USER once, then nobody. */
function poolListing(): pg.Pool {
  let listed = false;
  return {
    query: async () => {
      const rows = listed ? [] : [{ user_id: USER }];
      listed = true;
      return { rows };
    },
  } as unknown as pg.Pool;
}

describe('purgeDoneWorkItems batching (0291)', () => {
  beforeEach(() => {
    calls.length = 0;
    batchSizes = [];
    failAt = -1;
    vi.mocked(logger.error).mockClear();
  });

  it('stops after the first batch that is not full', async () => {
    batchSizes = [PURGE_BATCH, PURGE_BATCH, 7];
    const result = await purgeDoneWorkItems(poolListing(), logger);
    expect(calls).toHaveLength(3);
    expect(result).toEqual({ users: 1, items: 2 * PURGE_BATCH + 7, failed: 0 });
  });

  it('calls once for a user with nothing to delete', async () => {
    const result = await purgeDoneWorkItems(poolListing(), logger);
    expect(calls).toHaveLength(1);
    expect(result).toEqual({ users: 1, items: 0, failed: 0 });
  });

  it('gives one user at most MAX_BATCHES_PER_USER batches in a pass', async () => {
    batchSizes = Array.from({ length: MAX_BATCHES_PER_USER + 50 }, () => PURGE_BATCH);
    const result = await purgeDoneWorkItems(poolListing(), logger);
    expect(calls).toHaveLength(MAX_BATCHES_PER_USER);
    expect(result).toEqual({ users: 1, items: MAX_BATCHES_PER_USER * PURGE_BATCH, failed: 0 });
  });

  it('keeps the batches already committed when a later batch fails, and counts the failure', async () => {
    batchSizes = [PURGE_BATCH, PURGE_BATCH];
    failAt = 2;
    const result = await purgeDoneWorkItems(poolListing(), logger);
    expect(result).toEqual({ users: 0, items: 2 * PURGE_BATCH, failed: 1 });
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('boom');
  });
});
