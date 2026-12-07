import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SERVER_TIMEOUT_MS, temporalEnabled } from '../__fixtures__/temporal.js';
import { type Harness, startHarness } from './task-workflow-harness.js';
import { TURN_CHECK_INTERVAL_MS, TURN_WAIT_CAP_MS } from './turn-wait.js';

type Started = Awaited<ReturnType<Harness['start']>>;
type History = { events?: { timerStartedEventAttributes?: unknown }[] };

const timersOf = (history: unknown): number =>
  ((history as History).events ?? []).filter((e) => e.timerStartedEventAttributes != null).length;

/** A promise plus its resolver, to learn when an activity was reached. */
function signalled(): { reached: Promise<void>; reach: () => void } {
  let reach = (): void => undefined;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  return { reached, reach };
}

describe.skipIf(!temporalEnabled)('taskWorkflow turn wait', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  }, SERVER_TIMEOUT_MS);
  afterAll(async () => {
    await h.close();
  }, SERVER_TIMEOUT_MS);
  beforeEach(() => {
    h.calls.length = 0;
    h.events.length = 0;
    h.step.inputs.length = 0;
    h.turn.inputs.length = 0;
    h.step.impl = () => Promise.resolve({ kind: 'replied', replyEventId: 'R' });
    h.turn.impl = () => Promise.resolve(false);
  });

  it(
    'waits while an earlier task is unfinished, then runs the step exactly once',
    async () => {
      const seenWhileWaiting: string[][] = [];
      h.turn.impl = () => {
        seenWhileWaiting.push([...h.calls]);
        return Promise.resolve(h.turn.inputs.length < 3);
      };
      expect(await h.run(false)).toEqual({ replyEventId: 'R' });
      expect(h.turn.inputs).toHaveLength(3);
      expect(h.turn.inputs[0]).toEqual({ userId: 'U', taskId: 'T' });
      expect(seenWhileWaiting).toEqual([[], [], []]);
      expect(h.calls).toEqual([
        'status:running',
        'buildContext',
        'runAgentStep',
        'status:done',
        'event:task.completed',
      ]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'starts after one check and no sleep when nothing is ahead',
    async () => {
      const handle = await h.start();
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(h.turn.inputs).toHaveLength(1);
      expect(timersOf(await handle.fetchHistory())).toBe(0);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'proceeds once the wait cap is reached',
    async () => {
      h.turn.impl = () => Promise.resolve(true);
      const handle = await h.start();
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      const sleeps = TURN_WAIT_CAP_MS / TURN_CHECK_INTERVAL_MS;
      expect(h.turn.inputs).toHaveLength(sleeps + 1);
      expect(timersOf(await handle.fetchHistory())).toBe(sleeps);
      expect(h.calls.filter((c) => c === 'runAgentStep')).toHaveLength(1);
    },
    SERVER_TIMEOUT_MS,
  );

  /**
   * Resolves once the workflow sleeps in the turn wait (a timer started). Cancelling from inside the
   * turn check instead races its completion, which the test server then refuses for good
   * (ACTIVITY_UNKNOWN) and the workflow never ends. The clock stands still until a result is
   * awaited, so the timer cannot fire first.
   */
  async function sleeping(handle: Started): Promise<void> {
    await vi.waitFor(
      async () => {
        expect(timersOf(await handle.fetchHistory())).toBeGreaterThan(0);
      },
      { timeout: SERVER_TIMEOUT_MS },
    );
  }

  /** Cancel the workflow once `reached` resolves; returns what the cancellation left behind. */
  async function cancelAt(handle: Started, reached: Promise<void>) {
    await reached;
    await handle.cancel();
    const error = await handle.result().then(
      () => undefined,
      (e: unknown) => e,
    );
    const { status } = await handle.describe();
    return {
      status: status.name,
      error: (error as { cause?: { name?: string } } | undefined)?.cause?.name,
      calls: h.calls.filter((c) => c.startsWith('status:failed') || c.startsWith('event:')),
    };
  }

  it(
    'ends a task cancelled while it waits exactly as a task cancelled during its first step',
    async () => {
      const first = signalled();
      const release = signalled();
      h.step.impl = () => {
        first.reach();
        return release.reached.then(() => ({ kind: 'replied', replyEventId: 'R' }));
      };
      const baseline = await cancelAt(await h.start(), first.reached);
      release.reach();

      h.calls.length = 0;
      h.turn.impl = () => Promise.resolve(true);
      const waiting = await h.start();
      const cancelled = await cancelAt(waiting, sleeping(waiting));
      expect(baseline).toMatchObject({ status: 'CANCELLED', error: 'CancelledFailure' });
      expect(cancelled).toEqual(baseline);
      expect(h.calls).not.toContain('buildContext');
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'replays a history recorded before the turn wait existed',
    async () => {
      const old = await startHarness({ turnWait: false });
      try {
        const handle = await old.start();
        expect(await handle.result()).toEqual({ replyEventId: 'R' });
        expect(old.turn.inputs).toHaveLength(0);
        await expect(h.replay(await handle.fetchHistory())).resolves.toBeUndefined();
      } finally {
        await old.close();
      }
    },
    SERVER_TIMEOUT_MS,
  );
});
