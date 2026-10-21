import { createLogger } from '@magnet/service-kit';
import { describe, expect, it, vi } from 'vitest';
import { createLoop } from './loops.js';

const INTERVAL_MS = 100;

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
});
