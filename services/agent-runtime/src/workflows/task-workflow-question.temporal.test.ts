import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SERVER_TIMEOUT_MS, temporalEnabled } from '../__fixtures__/temporal.js';
import { type Harness, startHarness } from './task-workflow-harness.js';

const QUESTION = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OTHER = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const HOUR_MS = 3_600_000;

const state = {
  messages: [{ role: 'user', blocks: [{ type: 'text', text: 'ask' }] }],
  pending: [],
};
/**
 * A deadline `ms` from now on the test server's clock, which the workflow reads as Date.now(). Each
 * earlier test that waited on a result skipped that clock years past the host's, so the host clock
 * would give a deadline that has long passed.
 */
const fromNow = async (h: Harness, ms: number): Promise<string> =>
  new Date((await h.serverNow()) + ms).toISOString();

/** A step that asks once (question QUESTION, call TU) and replies once it resumes. */
function asksOnce(h: Harness, expiresAt: string): void {
  h.step.impl = (i: { resume?: unknown }) =>
    Promise.resolve(
      i.resume === undefined
        ? { kind: 'awaiting_question', toolUseId: 'TU', questionId: QUESTION, expiresAt, state }
        : { kind: 'replied', replyEventId: 'R' },
    );
}

describe.skipIf(!temporalEnabled)('taskWorkflow awaiting_question', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  }, SERVER_TIMEOUT_MS);
  afterAll(async () => {
    await h.close();
  }, SERVER_TIMEOUT_MS);

  beforeEach(() => {
    h.expiry.inputs.length = 0;
    h.expiry.outcome = 'expired';
  });

  it(
    'waits for the answer, resumes the step with the chosen option as the tool result and replies',
    async () => {
      asksOnce(h, await fromNow(h, HOUR_MS));
      const waiting = h.statusSeen('awaiting_approval');
      const handle = await h.start();
      await waiting;
      expect(h.step.inputs).toHaveLength(1);
      await handle.signal('questionAnswered', {
        questionId: QUESTION,
        optionIds: ['yes'],
      });
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs).toHaveLength(2);
      expect(h.expiry.inputs).toHaveLength(0);
      expect(h.step.inputs[1]?.resume).toEqual({
        ...state,
        completed: [
          { type: 'tool_result', toolUseId: 'TU', content: 'choice:yes', isError: false },
        ],
      });
      const statuses = h.calls.filter((c) => c.startsWith('status:'));
      expect(statuses).toEqual([
        'status:running',
        'status:awaiting_approval',
        'status:running',
        'status:done',
      ]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'keeps an answer that lands before the task waits',
    async () => {
      const release = h.holdStatus('awaiting_approval');
      asksOnce(h, await fromNow(h, HOUR_MS));
      const waiting = h.statusSeen('awaiting_approval');
      const handle = await h.start();
      await waiting;
      await handle.signal('questionAnswered', {
        questionId: QUESTION,
        optionIds: ['no'],
      });
      release();
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(JSON.stringify(h.step.inputs.at(-1)?.resume)).toContain('choice:no');
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'ignores an answer to another question and a malformed one, and waits on',
    async () => {
      asksOnce(h, await fromNow(h, HOUR_MS));
      const waiting = h.statusSeen('awaiting_approval');
      const handle = await h.start();
      await waiting;
      // Sent together: the test server's clock only skips once the client waits on the result.
      await Promise.all([
        handle.signal('questionAnswered', { questionId: OTHER, optionIds: ['x'] }),
        handle.signal('questionAnswered', { questionId: QUESTION, optionIds: [] }),
        handle.signal('questionAnswered', { questionId: QUESTION, optionIds: ['yes'] }),
      ]);
      await handle.result();
      expect(JSON.stringify(h.step.inputs.at(-1)?.resume)).toContain('choice:yes');
      expect(JSON.stringify(h.step.inputs.at(-1)?.resume)).not.toContain('choice:x');
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'resumes with the timeout text when the deadline passes with no answer',
    async () => {
      asksOnce(h, await fromNow(h, HOUR_MS));
      const before = h.calls.length;
      expect(await h.run(false)).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs.at(-1)?.resume).toEqual({
        ...state,
        completed: [
          {
            type: 'tool_result',
            toolUseId: 'TU',
            content: 'The user did not answer in time.',
            isError: false,
          },
        ],
      });
      expect(h.calls.slice(before)).not.toContain('describeQuestionAnswer');
      expect(h.expiry.inputs).toEqual([
        { userId: expect.any(String), taskId: expect.any(String), questionId: QUESTION },
      ]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'does not wait for a question that is already expired',
    async () => {
      asksOnce(h, await fromNow(h, -HOUR_MS));
      expect(await h.run(false)).toEqual({ replyEventId: 'R' });
      expect(JSON.stringify(h.step.inputs.at(-1)?.resume)).toContain('did not answer in time');
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'records the expiry for a deadline that has already passed',
    async () => {
      asksOnce(h, await fromNow(h, -HOUR_MS));
      await h.run(false);
      expect(h.expiry.inputs).toHaveLength(1);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'treats a deadline that does not parse as passed: no wait on NaN, the question expires',
    async () => {
      asksOnce(h, 'not a date');
      expect(await h.run(false)).toEqual({ replyEventId: 'R' });
      expect(h.expiry.inputs).toHaveLength(1);
      expect(JSON.stringify(h.step.inputs.at(-1)?.resume)).toContain('did not answer in time');
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'uses the answer whose signal lands after the deadline when expireQuestion finds it recorded',
    async () => {
      h.expiry.outcome = 'answered';
      // Already past: nothing waits on the result yet, so the test server's clock would not move.
      asksOnce(h, await fromNow(h, -60_000));
      const handle = await h.start();
      await vi.waitFor(() => expect(h.expiry.inputs).toHaveLength(1));
      await handle.signal('questionAnswered', { questionId: QUESTION, optionIds: ['late'] });
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(JSON.stringify(h.step.inputs.at(-1)?.resume)).toContain('choice:late');
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'resumes with the timeout text when the recorded answer never signals within the grace period',
    async () => {
      h.expiry.outcome = 'answered';
      asksOnce(h, await fromNow(h, 60_000));
      expect(await h.run(false)).toEqual({ replyEventId: 'R' });
      expect(JSON.stringify(h.step.inputs.at(-1)?.resume)).toContain('did not answer in time');
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'counts the question wait toward the wait limit',
    async () => {
      // Every resume asks again: the workflow must stop at the limit instead of looping.
      const expiresAt = await fromNow(h, -HOUR_MS);
      h.step.impl = () =>
        Promise.resolve({
          kind: 'awaiting_question',
          toolUseId: 'TU',
          questionId: QUESTION,
          expiresAt,
          state,
        });
      await expect(h.run(false)).rejects.toThrow();
      expect(h.calls).toContain('status:failed');
    },
    SERVER_TIMEOUT_MS,
  );
});
