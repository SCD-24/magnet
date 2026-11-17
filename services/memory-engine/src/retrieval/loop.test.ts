import type { Logger } from '@magnet/service-kit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startIndexLoop } from './loop.js';

const INTERVAL = 1000;
const ON = { enabled: true, intervalMs: INTERVAL };

const fakeLogger = () => ({ info: vi.fn(), error: vi.fn() });
const asLogger = (l: ReturnType<typeof fakeLogger>): Logger => l as unknown as Logger;

/** A run that stays in flight until `finish` is called. */
function heldRun() {
  const finishers: (() => void)[] = [];
  const run = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finishers.push(resolve);
      }),
  );
  return { run, finish: () => finishers.shift()?.() };
}

describe('startIndexLoop', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['the flag is off', { enabled: false, intervalMs: INTERVAL }],
    ['the interval is 0', { enabled: true, intervalMs: 0 }],
  ])('is disabled when %s and never runs', async (_name, config) => {
    const log = fakeLogger();
    const run = vi.fn(() => Promise.resolve());
    const loop = startIndexLoop(config, asLogger(log), run);
    await vi.advanceTimersByTimeAsync(INTERVAL * 5);
    expect(loop.enabled).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(log.info.mock.calls[0]?.[0]).toMatchObject({ event: 'retrieval.loop.disabled' });
    await loop.stop();
  });

  it('runs one interval after start, never twice at once, and again one interval after a run ends', async () => {
    const log = fakeLogger();
    const { run, finish } = heldRun();
    const loop = startIndexLoop(ON, asLogger(log), run);
    expect(log.info.mock.calls[0]?.[0]).toMatchObject({ event: 'retrieval.loop.started' });
    await vi.advanceTimersByTimeAsync(INTERVAL - 1);
    expect(run).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(INTERVAL * 5);
    expect(run).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(INTERVAL - 1);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    finish();
    await loop.stop();
  });

  it('stop waits for the run in flight and cancels the next one', async () => {
    const { run, finish } = heldRun();
    const loop = startIndexLoop(ON, asLogger(fakeLogger()), run);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    let stopped = false;
    const stopping = loop.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    await vi.advanceTimersByTimeAsync(INTERVAL * 5);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('logs a failed run and carries on', async () => {
    const log = fakeLogger();
    const run = vi.fn(() => Promise.reject(new Error('boom')));
    const loop = startIndexLoop(ON, asLogger(log), run);
    await vi.advanceTimersByTimeAsync(INTERVAL * 2);
    expect(run).toHaveBeenCalledTimes(2);
    expect(log.error.mock.calls[0]?.[0]).toEqual({
      event: 'retrieval.loop.run_failed',
      err: 'boom',
    });
    await loop.stop();
  });
});
