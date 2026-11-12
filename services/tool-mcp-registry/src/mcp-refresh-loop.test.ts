import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REFRESH_BATCH_SIZE,
  REFRESH_CONCURRENCY,
  REFRESH_TIMEOUT_MS,
  startRefreshLoop,
} from './mcp-refresh-loop.js';
import type { DueServer } from './mcp-refresh-loop.js';

const INTERVAL_MS = 1000;
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function due(id: string, ownerId = 'user'): DueServer {
  return { id, owner_id: ownerId };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('startRefreshLoop', () => {
  it('refreshes every due server each interval', async () => {
    const refresh = vi.fn().mockResolvedValue(undefined);
    const listDue = vi.fn().mockResolvedValue([due('a'), due('b', 'other')]);
    const loop = startRefreshLoop({ intervalMs: INTERVAL_MS, listDue, refresh, logger });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(refresh.mock.calls).toEqual([
      ['user', 'a'],
      ['other', 'b'],
    ]);
    await loop.close();
  });

  it('times out a hanging server and still refreshes the rest', async () => {
    logger.warn.mockClear();
    const refresh = vi.fn((_u: string, id: string) =>
      id === 'a' ? new Promise<void>(() => undefined) : Promise.resolve(),
    );
    const listDue = vi.fn().mockResolvedValue([due('a'), due('b'), due('c')]);
    const loop = startRefreshLoop({
      intervalMs: INTERVAL_MS,
      refreshTimeoutMs: 500,
      concurrency: 1,
      listDue,
      refresh,
      logger,
    });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(refresh.mock.calls.map((c) => c[1])).toEqual(['a', 'b', 'c']);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[1]).toBe('mcp server refresh failed');
    await loop.close();
  });

  it('does not leave a timer or unhandled rejection after a timeout', async () => {
    let fail: (e: Error) => void = () => undefined;
    const refresh = vi.fn(() => new Promise<void>((_, rej) => (fail = rej)));
    const listDue = vi.fn().mockResolvedValue([due('a')]);
    const loop = startRefreshLoop({
      intervalMs: INTERVAL_MS,
      refreshTimeoutMs: 500,
      listDue,
      refresh,
      logger,
    });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS + 500);
    fail(new Error('late'));
    await vi.advanceTimersByTimeAsync(0);
    await loop.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses the default timeout when none is injected', async () => {
    const refresh = vi.fn(() => new Promise<void>(() => undefined));
    const listDue = vi.fn().mockResolvedValue([due('a')]);
    const loop = startRefreshLoop({ intervalMs: INTERVAL_MS, listDue, refresh, logger });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS + REFRESH_TIMEOUT_MS);
    expect(logger.warn).toHaveBeenCalled();
    await loop.close();
  });

  it('never runs more refreshes at once than the concurrency bound', async () => {
    let active = 0;
    let peak = 0;
    const refresh = vi.fn(async () => {
      peak = Math.max(peak, ++active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
    });
    const servers = Array.from({ length: REFRESH_CONCURRENCY * 3 }, (_, i) => due(`s${i}`));
    const listDue = vi.fn().mockResolvedValue(servers);
    const loop = startRefreshLoop({ intervalMs: INTERVAL_MS, listDue, refresh, logger });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS + 100);
    expect(refresh).toHaveBeenCalledTimes(servers.length);
    expect(peak).toBe(REFRESH_CONCURRENCY);
    await loop.close();
  });

  it('asks for servers not refreshed within one interval', async () => {
    const listDue = vi.fn().mockResolvedValue([]);
    const loop = startRefreshLoop({
      intervalMs: INTERVAL_MS,
      listDue,
      refresh: vi.fn(),
      logger,
    });
    const before = Date.now();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    const cutoff = (listDue.mock.calls[0] as [Date, number])[0];
    expect(cutoff.getTime()).toBe(before);
    await loop.close();
  });

  it('keeps going when one server fails', async () => {
    const refresh = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(undefined);
    const listDue = vi.fn().mockResolvedValue([due('a'), due('b')]);
    const loop = startRefreshLoop({ intervalMs: INTERVAL_MS, listDue, refresh, logger });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalled();
    await loop.close();
  });

  it('survives a failing due query and runs again next interval', async () => {
    const listDue = vi.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue([]);
    const loop = startRefreshLoop({ intervalMs: INTERVAL_MS, listDue, refresh: vi.fn(), logger });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
    expect(listDue).toHaveBeenCalledTimes(2);
    await loop.close();
  });

  it('does not start a sweep while the previous one runs', async () => {
    let release: () => void = () => undefined;
    const refresh = vi.fn(() => new Promise<void>((r) => (release = r)));
    const listDue = vi.fn().mockResolvedValue([due('a')]);
    const loop = startRefreshLoop({ intervalMs: INTERVAL_MS, listDue, refresh, logger });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
    expect(listDue).toHaveBeenCalledTimes(1);
    release();
    await loop.close();
  });

  it('re-pins listed servers after the refresh pass', async () => {
    const order: string[] = [];
    const refresh = vi.fn(async () => void order.push('refresh'));
    const listDue = vi.fn().mockResolvedValue([due('a')]);
    const repinListed = vi.fn(async () => void order.push('repin'));
    const loop = startRefreshLoop({
      intervalMs: INTERVAL_MS,
      listDue,
      refresh,
      repinListed,
      logger,
    });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(order).toEqual(['refresh', 'repin']);
    expect(repinListed).toHaveBeenCalledWith(REFRESH_BATCH_SIZE);
    await loop.close();
  });

  it('logs a failing re-pin and keeps sweeping', async () => {
    logger.error.mockClear();
    const repinListed = vi.fn().mockRejectedValueOnce(new Error('pin down')).mockResolvedValue(0);
    const listDue = vi.fn().mockResolvedValue([]);
    const loop = startRefreshLoop({
      intervalMs: INTERVAL_MS,
      listDue,
      refresh: vi.fn(),
      repinListed,
      logger,
    });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(repinListed).toHaveBeenCalledTimes(2);
    expect(listDue).toHaveBeenCalledTimes(2);
    await loop.close();
  });

  it('still refreshes when repinListed is absent', async () => {
    const refresh = vi.fn().mockResolvedValue(undefined);
    const listDue = vi.fn().mockResolvedValue([due('a')]);
    const loop = startRefreshLoop({ intervalMs: INTERVAL_MS, listDue, refresh, logger });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(refresh).toHaveBeenCalledTimes(1);
    await loop.close();
  });

  it('is off when the interval is 0', async () => {
    const listDue = vi.fn().mockResolvedValue([]);
    const loop = startRefreshLoop({ intervalMs: 0, listDue, refresh: vi.fn(), logger });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 10);
    expect(listDue).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await loop.close();
  });

  it('close clears the timer and waits for the running sweep', async () => {
    let release: () => void = () => undefined;
    const refresh = vi.fn(() => new Promise<void>((r) => (release = r)));
    const listDue = vi.fn().mockResolvedValue([due('a')]);
    const loop = startRefreshLoop({ intervalMs: INTERVAL_MS, listDue, refresh, logger });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    let stopped = false;
    const stopping = loop.close().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
    expect(listDue).toHaveBeenCalledTimes(1);
  });
});
