import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApplicationFailure } from '@temporalio/workflow';
import { CONTROL_WAIT_MS, CONTROL_WAIT_TOTAL_MS } from '@magnet/runtime-contracts';
import type { ControlHolder } from './control-wait.js';
import { SERVER_TIMEOUT_MS, temporalEnabled } from '../__fixtures__/temporal.js';
import { type Harness, startHarness } from './task-workflow-harness.js';

const NO_CLIENT: ControlHolder = { holder: 'unknown', clientAbsent: true };
const FAILED_READ: ControlHolder = { holder: 'unknown', clientAbsent: false };
const USER: ControlHolder = { holder: 'user' };
const AGENT: ControlHolder = { holder: 'agent' };
/** Mirrors task-workflow.ts (not exported there). */
const MAX_STEP_ROUNDS = 32;

/** Timers that fired in a workflow history: each is a wait that ended on its timeout. */
function timersFired(history: unknown): number {
  const events = (history as { events?: { timerFiredEventAttributes?: unknown }[] }).events;
  return (events ?? []).filter((e) => e.timerFiredEventAttributes != null).length;
}

describe.skipIf(!temporalEnabled)('taskWorkflow control wait', () => {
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
    h.send.inputs.length = 0;
    h.step.impl = () => Promise.resolve({ kind: 'replied', replyEventId: 'R' });
    h.send.impl = () => Promise.resolve({ status: 'sent', messageId: 'M', duplicate: false });
    h.control.answers = [NO_CLIENT];
    h.control.reads = 0;
  });

  const STATE = { messages: [], pending: [] };
  const awaiting = (ids: string[]): Promise<unknown> =>
    Promise.resolve({ kind: 'awaiting_approval', approvalIds: ids, state: STATE });

  const controlThenReply = (i: { resume?: unknown }): Promise<unknown> =>
    i.resume === undefined
      ? Promise.resolve({ kind: 'awaiting_control', state: STATE })
      : Promise.resolve({ kind: 'replied', replyEventId: 'R' });

  it(
    'waits for the controlReleased signal when the user holds the computer, then resumes',
    async () => {
      h.step.impl = controlThenReply;
      h.control.answers = [USER];
      const handle = await h.start();
      await vi.waitFor(() => expect(h.control.reads).toBe(1));
      await handle.signal('controlReleased', { agentId: 'A' });
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs[1]?.resume).toEqual({ ...STATE, controlWait: 'released' });
      expect(h.calls).toContain('status:awaiting_control');
      expect(timersFired(await handle.fetchHistory())).toBe(0);
      await expect(h.replay(await handle.fetchHistory())).resolves.toBeUndefined();
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'resumes as held after one slice when no computer-runtime client is wired',
    async () => {
      h.step.impl = controlThenReply;
      const handle = await h.start();
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs).toHaveLength(2);
      expect(h.step.inputs[1]?.resume).toEqual({ ...STATE, controlWait: 'held' });
      // One CONTROL_WAIT_MS timer fired: the wait ended on its timeout, not on a signal.
      expect(timersFired(await handle.fetchHistory())).toBe(1);
    },
    SERVER_TIMEOUT_MS,
  );

  it.each([
    ['an attended', false],
    ['an unattended', true],
  ])(
    're-arms the wait while the user holds control and resumes %s run as held after 2 hours',
    async (_kind, unattended) => {
      h.step.impl = controlThenReply;
      h.control.answers = [USER];
      const handle = await h.start(unattended);
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs[1]?.resume).toEqual({ ...STATE, controlWait: 'held' });
      expect(timersFired(await handle.fetchHistory())).toBe(
        CONTROL_WAIT_TOTAL_MS / CONTROL_WAIT_MS,
      );
      const statuses = h.calls.filter((c) => c.startsWith('status:'));
      expect(statuses.slice(1, 3)).toEqual(['status:awaiting_control', 'status:running']);
      expect(h.events.map((e) => e.type)).not.toContain('task.failed');
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'resumes as released after one slice once the lock is back with the agent',
    async () => {
      h.step.impl = controlThenReply;
      h.control.answers = [USER, AGENT];
      const handle = await h.start();
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs[1]?.resume).toEqual({ ...STATE, controlWait: 'released' });
      expect(timersFired(await handle.fetchHistory())).toBe(1);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'keeps waiting through a failed lock read until the hand-back',
    async () => {
      h.step.impl = controlThenReply;
      h.control.answers = [USER, FAILED_READ, AGENT];
      const handle = await h.start();
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs[1]?.resume).toEqual({ ...STATE, controlWait: 'released' });
      expect(timersFired(await handle.fetchHistory())).toBe(2);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'does not count control suspensions toward the step round limit',
    async () => {
      const parks = MAX_STEP_ROUNDS + 3;
      // Each park reads USER on entry, waits one slice, then reads AGENT.
      h.control.answers = Array.from({ length: parks }, () => [USER, AGENT]).flat();
      h.step.impl = () =>
        Promise.resolve(
          h.step.inputs.length <= parks
            ? { kind: 'awaiting_control', state: STATE }
            : { kind: 'replied', replyEventId: 'R' },
        );
      expect(await h.run(false)).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs).toHaveLength(parks + 1);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'bounds a stale lock that ends every wait at the entry read by the step round cap',
    async () => {
      h.control.answers = [AGENT];
      h.step.impl = () => Promise.resolve({ kind: 'awaiting_control', state: STATE });
      const failure = await h.run(false).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as { cause?: { message?: string } }).cause?.message).toBe(
        'too_many_step_rounds',
      );
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'moves the task running -> awaiting_control -> running around a control wait',
    async () => {
      h.step.impl = controlThenReply;
      const handle = await h.start();
      await handle.signal('controlReleased', { agentId: 'A' });
      await handle.result();
      const statuses = h.calls.filter((c) => c.startsWith('status:'));
      expect(statuses).toEqual([
        'status:running',
        'status:awaiting_control',
        'status:running',
        'status:done',
      ]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'records task.failed when the step resumed after a control wait fails',
    async () => {
      h.step.impl = (i) =>
        i.resume === undefined
          ? Promise.resolve({ kind: 'awaiting_control', state: STATE })
          : Promise.reject(ApplicationFailure.nonRetryable('boom'));
      const held = h.statusSeen('awaiting_control');
      const handle = await h.start();
      await held;
      await handle.signal('controlReleased', { agentId: 'A' });
      await expect(handle.result()).rejects.toThrow();
      expect(h.calls).toContain('status:awaiting_control');
      expect(h.calls).toContain('status:failed');
      expect(h.events.at(-1)?.type).toBe('task.failed');
    },
    SERVER_TIMEOUT_MS,
  );

  const MIXED_STATE = {
    messages: [],
    pending: [{ toolUseId: 'C', awaitControl: true }],
  };

  it(
    'waits out the approval, then control, for a round with both; resumes with controlWait',
    async () => {
      h.step.impl = (i) =>
        Promise.resolve(
          i.resume === undefined
            ? { kind: 'awaiting_approval', approvalIds: ['AP'], state: MIXED_STATE }
            : { kind: 'replied', replyEventId: 'R' },
        );
      const handle = await h.start();
      await handle.signal('approvalResolved', { approvalId: 'AP', approved: true });
      await handle.result();
      const statuses = h.calls.filter((c) => c.startsWith('status:'));
      expect(statuses.slice(0, 5)).toEqual([
        'status:running',
        'status:awaiting_approval',
        'status:running',
        'status:awaiting_control',
        'status:running',
      ]);
      expect(h.step.inputs[1]?.resume).toEqual({ ...MIXED_STATE, controlWait: 'held' });
      expect(h.step.inputs).toHaveLength(2);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'does not lose a hand-back sent while an approval is open: the lock read ends the wait',
    async () => {
      h.step.impl = (i) => {
        if (i.resume === undefined) return awaiting(['AP']);
        return Promise.resolve(
          h.step.inputs.length === 2
            ? { kind: 'awaiting_control', state: STATE }
            : { kind: 'replied', replyEventId: 'R' },
        );
      };
      // Before CONTROL_WAIT_REARM_PATCH, control.reset() cleared this hand-back and the wait ran
      // its full CONTROL_WAIT_MS; the lock read on entering the wait now sees control is back.
      h.control.answers = [AGENT];
      const asked = h.statusSeen('awaiting_approval');
      const handle = await h.start();
      await asked;
      await handle.signal('controlReleased', { agentId: 'A' });
      await handle.signal('approvalResolved', { approvalId: 'AP', approved: true });
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(timersFired(await handle.fetchHistory())).toBe(0);
      expect(h.step.inputs[2]?.resume).toEqual({ ...STATE, controlWait: 'released' });
    },
    SERVER_TIMEOUT_MS,
  );
});
