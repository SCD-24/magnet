import { describe, expect, it, vi } from 'vitest';
import { createPollerMonitor } from './poller-monitor.js';
import type { PollerMonitorDeps } from './poller-monitor.js';

function fakeLogger() {
  return { warn: vi.fn(), info: vi.fn() } as unknown as PollerMonitorDeps['logger'] & {
    warn: ReturnType<typeof vi.fn>;
    info: ReturnType<typeof vi.fn>;
  };
}

const events = (fn: ReturnType<typeof vi.fn>): unknown[] =>
  fn.mock.calls.map((c) => (c[0] as { event: string }).event);

describe('createPollerMonitor', () => {
  it('warns once when no worker polls the queue, and logs recovery', async () => {
    const logger = fakeLogger();
    let pollers = 0;
    const monitor = createPollerMonitor({
      probe: () => Promise.resolve(pollers),
      queues: ['agent-worker'],
      logger,
    });
    await monitor.check();
    await monitor.check();
    expect(events(logger.warn)).toEqual(['temporal.no_pollers']);
    expect(logger.warn.mock.calls[0]?.[0]).toEqual({
      event: 'temporal.no_pollers',
      queue: 'agent-worker',
    });
    pollers = 2;
    await monitor.check();
    expect(events(logger.info)).toEqual(['temporal.pollers_restored']);
  });

  it('stays quiet while the queue is polled from the start', async () => {
    const logger = fakeLogger();
    const monitor = createPollerMonitor({
      probe: () => Promise.resolve(1),
      queues: ['agent-worker'],
      logger,
    });
    await monitor.check();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('logs a failing probe once and never throws', async () => {
    const logger = fakeLogger();
    const monitor = createPollerMonitor({
      probe: () => Promise.reject(new Error('unavailable')),
      queues: ['agent-worker'],
      logger,
    });
    await expect(monitor.check()).resolves.toBeUndefined();
    await monitor.check();
    expect(events(logger.warn)).toEqual(['temporal.poller_probe_failed']);
  });

  it('checks on its interval until stopped', async () => {
    vi.useFakeTimers();
    try {
      const probe = vi.fn(() => Promise.resolve(1));
      const monitor = createPollerMonitor({
        probe,
        queues: ['agent-worker'],
        logger: fakeLogger(),
        intervalMs: 1_000,
      });
      monitor.start();
      monitor.start();
      await vi.advanceTimersByTimeAsync(2_500);
      expect(probe).toHaveBeenCalledTimes(2);
      monitor.stop();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
