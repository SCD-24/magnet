import { fakePool } from '@magnet/db/testing';
import { createLogger } from '@magnet/service-kit';
import { describe, expect, it, vi } from 'vitest';
import { createLoop, eventDrain } from './loops.js';

const INTERVAL_MS = 100;
const USER_OK = '01ARZ3NDEKTSV4RRFFQ69G5FA1';
const USER_FAILING = '01ARZ3NDEKTSV4RRFFQ69G5FA2';
const EVENT_IDS = ['01ARZ3NDEKTSV4RRFFQ69G5FB0', '01ARZ3NDEKTSV4RRFFQ69G5FB1'];
const SAVE_CURSOR_SQL = 'INSERT INTO runtime.subscription_cursor';

/** A pool serving one event per user id, failing the trigger read of USER_FAILING. */
function drainPool(users: string[]) {
  const rows = users.map((user_id, i) => ({
    id: EVENT_IDS[i],
    user_id,
    type: 'ext.ping',
    source: 'web',
    payload: {},
    trust: 'user',
  }));
  const { pool, calls } = fakePool({
    handler: (sql, params) => {
      if (sql.includes('FROM event_log.event')) return rows;
      if (sql.includes('scheduling."trigger"') && params[0] === USER_FAILING)
        return new Error('db');
      return [];
    },
  });
  const saves = (): unknown[] =>
    calls.filter((c) => c.sql.startsWith(SAVE_CURSOR_SQL)).map((c) => c.params?.[1]);
  return { pool, saves };
}

describe('loops', () => {
  const logger = createLogger('test', 'silent');

  it('keeps looping after a failing iteration and stop() awaits it', async () => {
    vi.useFakeTimers();
    try {
      const task = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValue(undefined);
      const loop = createLoop('t', INTERVAL_MS, task, logger);
      loop.start();
      await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
      expect(task.mock.calls.length).toBeGreaterThanOrEqual(2);
      await loop.stop();
      const calls = task.mock.calls.length;
      await vi.advanceTimersByTimeAsync(INTERVAL_MS * 5);
      expect(task).toHaveBeenCalledTimes(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it('saves the event cursor once per batch, at its last row', async () => {
    const { pool, saves } = drainPool([USER_OK, USER_OK]);
    const temporal = { workflow: { start: vi.fn() } };
    await eventDrain({ pool, logger, temporal });
    expect(saves()).toEqual([EVENT_IDS[1]]);
  });

  it('saves the cursor at the last handled row when a later row fails', async () => {
    const { pool, saves } = drainPool([USER_OK, USER_FAILING]);
    const temporal = { workflow: { start: vi.fn() } };
    await expect(eventDrain({ pool, logger, temporal })).rejects.toThrow('db');
    expect(saves()).toEqual([EVENT_IDS[0]]);
  });
});
