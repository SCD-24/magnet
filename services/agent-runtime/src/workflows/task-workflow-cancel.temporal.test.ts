import { ApplicationFailure } from '@temporalio/workflow';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SERVER_TIMEOUT_MS, temporalEnabled } from '../__fixtures__/temporal.js';
import { TASK_CANCEL_SIGNAL } from './task-cancel.js';
import { CHANNEL, type Harness, startHarness } from './task-workflow-harness.js';

type Started = Awaited<ReturnType<Harness['start']>>;

/** A promise plus its resolver, to learn when an activity was reached. */
function signalled(): { reached: Promise<void>; reach: () => void } {
  let reach = (): void => undefined;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  return { reached, reach };
}

const STATE = { messages: [], pending: [] };
const CANCELLED_EVENT = {
  type: 'task.cancelled',
  payload: { taskId: 'T', agentId: 'A', threadId: 'TH', reason: 'user' },
};
/** Built-in query every workflow answers; used only to wait until the workflow caught up. */
const STACK_TRACE_QUERY = '__stack_trace';
/** Longest wait for the workflow to park on its control-wait timer, in milliseconds. */
const PARK_TIMEOUT_MS = 30_000;

/** Timers a workflow history has started: one per wait that parked on a timeout. */
function timersStarted(history: unknown): number {
  const events = (history as { events?: { timerStartedEventAttributes?: unknown }[] }).events;
  return (events ?? []).filter((e) => e.timerStartedEventAttributes != null).length;
}
const COMPLETED_EVENT = {
  type: 'task.completed',
  payload: { taskId: 'T', threadId: 'TH', replyEventId: 'R' },
};

describe.skipIf(!temporalEnabled)('taskWorkflow user cancel', () => {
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
    delete h.committed.end;
    h.cancelFailures.remaining = 0;
    h.failStatus.clear();
  });

  /** Once `reached`, stop the task as the cancel subscriber does: the reason, then the cancel. */
  async function stopAt(handle: Started, reached: Promise<void>) {
    await reached;
    await handle.signal(TASK_CANCEL_SIGNAL, { reason: 'user' });
    await handle.cancel();
    await expect(handle.result()).rejects.toThrow();
    return (await handle.describe()).status.name;
  }

  /**
   * Stop the task once `reached`, as stopAt does, without waiting for its end. Resolves once the
   * workflow has applied the cancel: a query is answered only after the pending events are.
   */
  async function stopLate(handle: Started, reached: Promise<void>): Promise<void> {
    await reached;
    await handle.signal(TASK_CANCEL_SIGNAL, { reason: 'user' });
    await handle.cancel();
    await handle.query(STACK_TRACE_QUERY);
  }

  /** What a task whose reply won the race leaves: done, task.completed, delivered, no cancel. */
  async function expectFinished(handle: Started, result: unknown): Promise<void> {
    expect(result).toEqual({ replyEventId: 'R' });
    expect((await handle.describe()).status.name).toBe('COMPLETED');
    expect(h.events).toEqual([COMPLETED_EVENT]);
    expect(h.calls).toContain('status:done');
    expect(h.calls).toContain('deliverNotify');
    expect(h.calls).not.toContain('status:cancelled');
    expect(h.calls).not.toContain('status:failed');
  }

  /** What every user-cancelled task leaves: cancelled, task.cancelled, no failure, no reply. */
  function expectStopped(status: string): void {
    expect(status).toBe('CANCELLED');
    expect(h.calls).toContain('status:cancelled');
    expect(h.events).toEqual([CANCELLED_EVENT]);
    expect(h.calls).not.toContain('status:failed');
    expect(h.calls).not.toContain('status:done');
  }

  it(
    'records a task stopped while a step runs as cancelled, then replays',
    async () => {
      const running = signalled();
      const release = signalled();
      h.step.impl = () => {
        running.reach();
        return release.reached.then(() => ({ kind: 'replied', replyEventId: 'R' }));
      };
      const handle = await h.start();
      const status = await stopAt(handle, running.reached);
      release.reach();
      expectStopped(status);
      await expect(h.replay(await handle.fetchHistory())).resolves.toBeUndefined();
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'keeps retrying a failing cancel record until the task is recorded as cancelled',
    async () => {
      const waiting = signalled();
      h.turn.impl = () => {
        waiting.reach();
        return Promise.resolve(true);
      };
      // More failures than any bounded retry used to allow (5 attempts).
      h.cancelFailures.remaining = 6;
      expectStopped(await stopAt(await h.start(), waiting.reached));
      expect(h.cancelFailures.remaining).toBe(0);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'records a task stopped while it waits for its turn as cancelled',
    async () => {
      const waiting = signalled();
      h.turn.impl = () => {
        waiting.reach();
        return Promise.resolve(true);
      };
      expectStopped(await stopAt(await h.start(), waiting.reached));
      expect(h.calls).not.toContain('runAgentStep');
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'completes a task whose step reply committed before the cancel was recorded, then replays',
    async () => {
      const running = signalled();
      const release = signalled();
      h.step.impl = () => {
        running.reach();
        // The worker's reply commits; the activity's own completion is still on its way.
        h.committed.end = { kind: 'replied', replyEventId: 'R' };
        return release.reached.then(() => ({ kind: 'replied', replyEventId: 'R' }));
      };
      const handle = await h.start(false, { channel: CHANNEL });
      await stopLate(handle, running.reached);
      await expectFinished(handle, await handle.result());
      release.reach();
      await expect(h.replay(await handle.fetchHistory())).resolves.toBeUndefined();
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'fails a task whose reply won the race but whose completion failed: task.failed, blocker',
    async () => {
      const running = signalled();
      const release = signalled();
      h.step.impl = () => {
        running.reach();
        h.committed.end = { kind: 'replied', replyEventId: 'R' };
        return release.reached.then(() => ({ kind: 'replied', replyEventId: 'R' }));
      };
      h.failStatus.set('done', ApplicationFailure.nonRetryable('status_down'));
      const handle = await h.start(false, { channel: CHANNEL });
      await stopLate(handle, running.reached);
      await expect(handle.result()).rejects.toThrow();
      release.reach();
      expect((await handle.describe()).status.name).toBe('FAILED');
      expect(h.calls).toContain('status:failed');
      expect(h.events.map((e) => e.type)).toEqual(['task.failed']);
      expect(h.calls.filter((c) => c === 'deliverNotify')).toHaveLength(1);
      expect(h.calls).not.toContain('loadReplyText');
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'completes a task the cancel reached while it was finishing: done, task.completed, delivered',
    async () => {
      // 'done' is written, but the workflow is still in that activity when the cancel lands.
      const release = h.holdStatus('done');
      const finished = h.statusSeen('done');
      const handle = await h.start(false, { channel: CHANNEL });
      await stopLate(handle, finished);
      release();
      await expectFinished(handle, await handle.result());
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'still stops a task that a cancel without a reason (a deleted agent) reached while finishing',
    async () => {
      const release = h.holdStatus('done');
      const finished = h.statusSeen('done');
      const handle = await h.start(false, { channel: CHANNEL });
      await finished;
      await handle.cancel();
      await handle.query(STACK_TRACE_QUERY);
      release();
      await expect(handle.result()).rejects.toThrow();
      expect((await handle.describe()).status.name).toBe('CANCELLED');
      expect(h.events).toEqual([]);
      expect(h.calls).not.toContain('deliverNotify');
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'records a task stopped while it waits for the user to hand back control as cancelled',
    async () => {
      h.step.impl = () => Promise.resolve({ kind: 'awaiting_control', state: STATE });
      const handle = await h.start();
      // Stopping at the status write races the entry lock read, and the time-skipping test server
      // rejects a cancel request for an activity that completed meanwhile and never retries that
      // workflow task. So the cancel waits for the timer instead; the status-write-to-entry-read
      // window is no longer hit here (a test-server limit), and the real-server 60/60 run is the
      // only check on it.
      const parked = vi.waitFor(
        async () => expect(timersStarted(await handle.fetchHistory())).toBe(1),
        {
          timeout: PARK_TIMEOUT_MS,
        },
      );
      expectStopped(await stopAt(handle, parked));
      expect(h.events.map((e) => e.type)).not.toContain('task.failed');
      expect(h.step.inputs).toHaveLength(1);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'records a task stopped while it awaits an approval as cancelled',
    async () => {
      h.step.impl = () =>
        Promise.resolve({ kind: 'awaiting_approval', approvalIds: ['AP'], state: STATE });
      const asked = h.statusSeen('awaiting_approval');
      const handle = await h.start();
      expectStopped(await stopAt(handle, asked));
      expect(h.calls).toContain('status:awaiting_approval');
      expect(h.step.inputs).toHaveLength(1);
    },
    SERVER_TIMEOUT_MS,
  );
});
