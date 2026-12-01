import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * The two-phase wait of delegations (#884 B2b), without a Temporal server: `condition` is a
 * fake-timer poll, `patched` is switchable, and the runs are plain objects.
 */
const sdk = vi.hoisted(() => ({
  patches: new Set<string>(),
  warn: vi.fn(),
  scopes: [] as unknown[],
  pending: [] as Array<() => void>,
}));

/** The wrap-up scope: `run` calls the function; `cancel` ends the pending requests as the SDK does. */
class FakeScope {
  cancelled = false;
  constructor() {
    sdk.scopes.push(this);
  }
  run<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }
  cancel(): void {
    this.cancelled = true;
    for (const end of sdk.pending.splice(0)) end();
  }
}

vi.mock('@temporalio/workflow', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@temporalio/workflow')>()),
  CancellationScope: FakeScope,
  isCancellation: (e: unknown) => (e as { name?: string }).name === 'CancelledFailure',
  patched: (id: string) => sdk.patches.has(id),
  log: { warn: sdk.warn },
  condition: (fn: () => boolean, ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      const started = Date.now();
      const poll = (): void => {
        if (fn()) resolve(true);
        else if (Date.now() - started >= ms) resolve(false);
        else setTimeout(poll, 1000);
      };
      poll();
    }),
}));

const { DELEGATION_WRAP_UP_PATCH, awaitRuns } = await import('./delegation-runs.js');
type Run = Parameters<typeof awaitRuns>[1][number];
type Acts = Parameters<typeof awaitRuns>[3];

const MINUTE = 60_000;
const LIMIT = 60 * MINUTE;
const GRACE = 5 * MINUTE;
const input = {
  ...{ taskId: 'T', userId: 'U', ownerAgentId: 'A', threadId: 'TH' },
  ...{ sourceEventId: 'E', mode: 'normal' as const, userText: 'hello' },
};

function run(childTaskId: string): Run & { cancel: ReturnType<typeof vi.fn> } {
  const cancel = vi.fn();
  const r = {
    prepared: { kind: 'delegate', call: { toolUseId: `TU-${childTaskId}` }, res: { childTaskId } },
    scope: { cancel },
    done: Promise.resolve(),
    cancel,
  };
  return r as unknown as Run & { cancel: ReturnType<typeof vi.fn> };
}

describe('awaitRuns', () => {
  const requestWrapUp = vi.fn();
  const acts = { requestWrapUp } as unknown as Acts;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    requestWrapUp.mockResolvedValue({ requested: true });
    sdk.patches = new Set([DELEGATION_WRAP_UP_PATCH]);
    sdk.scopes = [];
    sdk.pending = [];
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks only the children still running at limit minus grace, once, with the workflow own ids', async () => {
    const [fast, slow] = [run('C1'), run('C2')];
    const waited = awaitRuns(input, [fast, slow], LIMIT, acts);
    await vi.advanceTimersByTimeAsync(MINUTE);
    fast.outcome = 'completed';
    await vi.advanceTimersByTimeAsync(LIMIT - GRACE - 2 * MINUTE);
    expect(requestWrapUp).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(requestWrapUp.mock.calls).toEqual([
      [{ userId: 'U', parentTaskId: 'T', childTaskId: 'C2' }],
    ]);
    slow.outcome = 'completed';
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await waited).toEqual(['completed', 'completed']);
    expect(slow.cancel).not.toHaveBeenCalled();
    expect(requestWrapUp).toHaveBeenCalledTimes(1);
  });

  it('cancels a child that is still running at the limit, after the grace, and reports it timed out', async () => {
    const [done, hung] = [run('C1'), run('C2')];
    done.outcome = 'completed';
    const waited = awaitRuns(input, [done, hung], LIMIT, acts);
    await vi.advanceTimersByTimeAsync(LIMIT - GRACE + MINUTE);
    expect(requestWrapUp).toHaveBeenCalledTimes(1);
    expect(hung.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(GRACE);
    expect(await waited).toEqual(['completed', 'timed_out']);
    expect(hung.cancel).toHaveBeenCalledTimes(1);
    expect(done.cancel).not.toHaveBeenCalled();
    expect(hung.timedOut).toBe(true);
  });

  it('asks nobody when every child finishes before the soft deadline', async () => {
    const r = run('C1');
    const waited = awaitRuns(input, [r], LIMIT, acts);
    await vi.advanceTimersByTimeAsync(MINUTE);
    r.outcome = 'failed';
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await waited).toEqual(['failed']);
    expect(requestWrapUp).not.toHaveBeenCalled();
  });

  it('still cancels at the limit when the request fails', async () => {
    requestWrapUp.mockRejectedValue(new Error('down'));
    const r = run('C1');
    const waited = awaitRuns(input, [r], LIMIT, acts);
    await vi.advanceTimersByTimeAsync(LIMIT + MINUTE);
    expect(await waited).toEqual(['timed_out']);
    expect(r.cancel).toHaveBeenCalledTimes(1);
    expect(sdk.warn).toHaveBeenCalledTimes(1);
  });

  it('does not let a wrap-up request that never answers push the wait past the limit', async () => {
    requestWrapUp.mockImplementation(
      () =>
        new Promise((_, reject) => {
          sdk.pending.push(() =>
            reject(Object.assign(new Error('cancelled'), { name: 'CancelledFailure' })),
          );
        }),
    );
    const r = run('C1');
    let result: string[] | undefined;
    void awaitRuns(input, [r], LIMIT, acts).then((o) => (result = o));
    await vi.advanceTimersByTimeAsync(LIMIT - GRACE + MINUTE);
    expect(requestWrapUp).toHaveBeenCalledTimes(1);
    expect(r.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(GRACE - MINUTE + 1000);
    expect(result).toEqual(['timed_out']);
    expect(r.cancel).toHaveBeenCalledTimes(1);
    expect(sdk.warn).not.toHaveBeenCalled();
    expect((sdk.scopes[0] as FakeScope).cancelled).toBe(true);
  });

  it('keeps the single wait of a workflow that started before the patch', async () => {
    sdk.patches = new Set();
    const r = run('C1');
    const waited = awaitRuns(input, [r], LIMIT, acts);
    await vi.advanceTimersByTimeAsync(LIMIT - MINUTE);
    expect(r.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(await waited).toEqual(['timed_out']);
    expect(requestWrapUp).not.toHaveBeenCalled();
  });
});
