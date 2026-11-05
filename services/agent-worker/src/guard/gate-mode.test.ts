import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GATE_MODE_CACHE_MS,
  GATE_MODE_MAX_FAILING_AGENTS,
  GATE_MODE_RETRY_MS,
  createGateModeCache,
} from './gate-mode.js';

const X = 'agent-x';
const Y = 'agent-y';

const reads = (...answers: (string | Error)[]) => {
  let i = 0;
  return vi.fn(() => {
    const a = answers[Math.min(i++, answers.length - 1)] as string | Error;
    return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
  });
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('createGateModeCache', () => {
  it.each([
    ['off', false],
    ['shadow', false],
    ['enforce', true],
  ])('a healthy Guard answering %s decides', async (mode, enforced) => {
    expect(await createGateModeCache()(X, reads(mode))).toBe(enforced);
  });

  it.each(['', 'ENFORCE', 'on'])('an unknown answer %j marks as enforce', async (mode) => {
    expect(await createGateModeCache()(X, reads(mode))).toBe(true);
  });

  it('an error marks as enforce, and so does a resolver that throws', async () => {
    expect(await createGateModeCache()(X, reads(new Error('unreachable')))).toBe(true);
    const noGuard = () => {
      throw new Error('Guard is not configured');
    };
    expect(await createGateModeCache()(X, noGuard)).toBe(true);
  });

  it('an error after a healthy off marks as enforce: the old answer is not kept', async () => {
    const gate = createGateModeCache();
    const read = reads('off', new Error('unreachable'));
    expect(await gate(X, read)).toBe(false);
    vi.advanceTimersByTime(GATE_MODE_CACHE_MS);
    expect(await gate(X, read)).toBe(true);
  });

  it('calls the Guard once per cache period, and a change takes hold when it expires', async () => {
    const gate = createGateModeCache();
    const read = reads('off', 'enforce');
    expect(await gate(X, read)).toBe(false);
    vi.advanceTimersByTime(GATE_MODE_CACHE_MS - 1);
    expect(await gate(X, read)).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(await gate(X, read)).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('concurrent reads share one call', async () => {
    const gate = createGateModeCache();
    const read = reads('off');
    expect(await Promise.all([gate(X, read), gate(X, read), gate(X, read)])).toEqual([
      false,
      false,
      false,
    ]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a failed read is not repeated per call and is retried sooner than a healthy one', async () => {
    const gate = createGateModeCache();
    const read = reads(new Error('unreachable'), 'off');
    expect(await gate(X, read)).toBe(true);
    vi.advanceTimersByTime(GATE_MODE_RETRY_MS - 1);
    expect(await gate(X, read)).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(await gate(X, read)).toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('logs the first answer and each change, not every read', async () => {
    const logger = { warn: vi.fn() };
    const gate = createGateModeCache(logger);
    const read = reads('off', 'off', 'enforce', new Error('unreachable'));
    for (let i = 0; i < 4; i++) {
      await gate(X, read);
      vi.advanceTimersByTime(GATE_MODE_CACHE_MS);
    }
    const logged = logger.warn.mock.calls.map(([o]) => o as { mode: string; enforced: boolean });
    expect(logged).toEqual([
      expect.objectContaining({ event: 'gate_mode.read', mode: 'off', enforced: false }),
      expect.objectContaining({ event: 'gate_mode.read', mode: 'enforce', enforced: true }),
      expect.objectContaining({
        event: 'gate_mode.read',
        mode: 'unreadable',
        enforced: true,
        error: 'unreachable',
      }),
    ]);
  });

  it('keeps the log to changes while one agent fails and another is healthy', async () => {
    const logger = { warn: vi.fn() };
    const gate = createGateModeCache(logger);
    const failing = reads(new Error('no svid'));
    await gate(X, failing);
    await gate(Y, reads('off'));
    vi.advanceTimersByTime(GATE_MODE_CACHE_MS);
    await gate(X, failing);
    await gate(Y, reads('off'));
    vi.advanceTimersByTime(GATE_MODE_CACHE_MS);
    await gate(X, reads('off'));
    const logged = logger.warn.mock.calls.map(([o]) => o as { mode: string; agentId: string });
    expect(logged.map((o) => [o.agentId, o.mode])).toEqual([
      [X, 'unreadable'],
      [Y, 'off'],
      [X, 'off'],
    ]);
  });

  describe('one agent failing', () => {
    /** A read that stays open until the test settles it. */
    const held = () => {
      const settled = {} as { answer: (mode: string) => void; fail: (err: Error) => void };
      const open = new Promise<string>((answer, fail) => Object.assign(settled, { answer, fail }));
      return { read: vi.fn(() => open), ...settled };
    };

    it('does not stall another agent, and the good answer serves everyone after it', async () => {
      const gate = createGateModeCache();
      const stalled = held();
      const own = gate(X, stalled.read);
      expect(await gate(Y, reads('off'))).toBe(false);
      stalled.fail(new Error('no svid'));
      expect(await own).toBe(true);
      const unused = reads('enforce');
      expect(await gate(Y, unused)).toBe(false);
      expect(await gate(X, unused)).toBe(false);
      expect(unused).not.toHaveBeenCalled();
    });

    it('does not spend another agent its read, or overwrite the good answer', async () => {
      const gate = createGateModeCache();
      const failing = reads(new Error('no svid'));
      expect(await gate(X, failing)).toBe(true);
      const healthy = reads('off');
      expect(await gate(Y, healthy)).toBe(false);
      expect(healthy).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(GATE_MODE_CACHE_MS - 1);
      expect(await gate(X, failing)).toBe(false);
      expect(failing).toHaveBeenCalledTimes(1);
    });

    it('spaces its own retries, once per period however often it asks', async () => {
      const gate = createGateModeCache();
      const failing = reads(new Error('no svid'));
      for (let i = 1; i <= 3; i++) {
        expect(await Promise.all([gate(X, failing), gate(X, failing)])).toEqual([true, true]);
        vi.advanceTimersByTime(GATE_MODE_RETRY_MS - 1);
        expect(await gate(X, failing)).toBe(true);
        expect(failing).toHaveBeenCalledTimes(i);
        vi.advanceTimersByTime(1);
      }
    });

    it('with the Guard down every agent fails on its own and marks as enforce', async () => {
      const gate = createGateModeCache();
      const down = reads(new Error('unreachable'));
      expect(await gate(X, down)).toBe(true);
      expect(await gate(Y, down)).toBe(true);
      expect(down).toHaveBeenCalledTimes(2);
    });

    it('a slow read that started first does not replace a newer answer', async () => {
      const gate = createGateModeCache();
      const slow = held();
      const own = gate(X, slow.read);
      vi.advanceTimersByTime(1);
      expect(await gate(Y, reads('enforce'))).toBe(true);
      slow.answer('off');
      expect(await own).toBe(true);
      expect(await gate(Y, reads('off'))).toBe(true);
    });

    it('remembers a bounded number of failing agents, forgetting the oldest first', async () => {
      const gate = createGateModeCache();
      const failing = reads(new Error('no svid'));
      for (let i = 0; i <= GATE_MODE_MAX_FAILING_AGENTS; i++)
        await gate(`agent-${String(i)}`, failing);
      failing.mockClear();
      await gate('agent-1', failing);
      expect(failing).not.toHaveBeenCalled();
      await gate('agent-0', failing);
      expect(failing).toHaveBeenCalledTimes(1);
    });
  });
});
