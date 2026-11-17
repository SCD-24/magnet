import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApplicationFailure } from '@temporalio/workflow';
import { MODEL_GATEWAY_CODE_DETAIL, WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import type { ControlHolder } from './control-wait.js';
import { SERVER_TIMEOUT_MS, temporalEnabled } from '../__fixtures__/temporal.js';
import { CHANNEL, type Harness, startHarness } from './task-workflow-harness.js';

const NO_CLIENT: ControlHolder = { holder: 'unknown', clientAbsent: true };

type Scheduled = {
  activityType?: { name?: string };
  input?: { payloads?: { data?: Uint8Array }[] };
};
type History = { events?: { activityTaskScheduledEventAttributes?: Scheduled | null }[] };

/** The decoded input of the first scheduled activity named `name` in a workflow history. */
const activityInput = (history: unknown, name: string): unknown => {
  const events = (history as History).events ?? [];
  const found = events.find(
    (e) => e.activityTaskScheduledEventAttributes?.activityType?.name === name,
  );
  const data = found?.activityTaskScheduledEventAttributes?.input?.payloads?.[0]?.data;
  return data === undefined ? undefined : JSON.parse(new TextDecoder().decode(data));
};

describe.skipIf(!temporalEnabled)('taskWorkflow', () => {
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
  const awaitThenReply =
    (ids: string[]) =>
    (i: { resume?: unknown }): Promise<unknown> =>
      i.resume === undefined
        ? awaiting(ids)
        : Promise.resolve({ kind: 'replied', replyEventId: 'R' });

  const CALL = { toolUseId: 'TU', requestId: 'RQ', input: { recipient: 'bob', text: 'hi' } };
  const messagesThenReply =
    (approvalIds: string[] = []) =>
    (i: { resume?: unknown }): Promise<unknown> =>
      i.resume === undefined
        ? Promise.resolve({ kind: 'agent_messages', calls: [CALL], approvalIds, state: STATE })
        : Promise.resolve({ kind: 'replied', replyEventId: 'R' });

  it(
    'sends agent messages and resumes with their tool results',
    async () => {
      h.step.impl = messagesThenReply();
      expect(await h.run(false)).toEqual({ replyEventId: 'R' });
      expect(h.send.inputs).toEqual([
        {
          userId: 'U',
          taskId: 'T',
          senderAgentId: 'A',
          definitionVersion: '',
          requestId: 'RQ',
          input: CALL.input,
          threadId: 'TH',
        },
      ]);
      expect(h.step.inputs[1]?.resume).toEqual({
        ...STATE,
        completed: [
          { type: 'tool_result', toolUseId: 'TU', content: 'message sent (id M)', isError: false },
        ],
      });
      expect(h.calls).not.toContain('status:awaiting_approval');
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'returns a rejected send to the model as an error result',
    async () => {
      h.step.impl = messagesThenReply();
      h.send.impl = () => Promise.resolve({ status: 'rejected', error: 'nope' });
      await h.run(false);
      expect(h.step.inputs[1]?.resume).toMatchObject({
        completed: [{ toolUseId: 'TU', content: 'nope', isError: true }],
      });
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'suspends on an ASK, then retries the send once with the same request id',
    async () => {
      h.step.impl = messagesThenReply();
      h.send.impl = () =>
        Promise.resolve(
          h.send.inputs.length === 1
            ? { status: 'awaiting_approval', approvalId: 'AP' }
            : { status: 'sent', messageId: 'M2', duplicate: false },
        );
      const handle = await h.start();
      await handle.signal('approvalResolved', { approvalId: 'AP', approved: true });
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(h.send.inputs.map((i) => i.requestId)).toEqual(['RQ', 'RQ']);
      expect(h.calls).toContain('status:awaiting_approval');
      expect(h.step.inputs[1]?.resume).toMatchObject({
        completed: [{ toolUseId: 'TU', content: 'message sent (id M2)', isError: false }],
      });
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'reports an unanswered ASK as an error result after the wait',
    async () => {
      h.step.impl = messagesThenReply();
      h.send.impl = () => Promise.resolve({ status: 'awaiting_approval', approvalId: 'AP' });
      expect(await h.run(false)).toEqual({ replyEventId: 'R' });
      expect(h.send.inputs).toHaveLength(2);
      expect(h.step.inputs[1]?.resume).toMatchObject({
        completed: [{ toolUseId: 'TU', isError: true }],
      });
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'resumes with state after the approval signal',
    async () => {
      h.step.impl = awaitThenReply(['AP']);
      const handle = await h.start();
      await handle.signal('approvalResolved', { approvalId: 'AP', approved: true });
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs[1]?.resume).toEqual(STATE);
      expect(h.calls).toContain('status:awaiting_approval');
      expect(h.calls.at(-2)).toBe('status:done');
    },
    SERVER_TIMEOUT_MS,
  );

  const USAGE = {
    model: 'm',
    provider: 'p',
    inputTokens: 11,
    outputTokens: 7,
    cacheReadTokens: 3,
    cacheWriteTokens: 2,
    costUsdMicros: 1234,
    pricingKnown: true,
    fallbackFrom: 'a:b',
  };

  it(
    'passes the usage of an approval-suspended step intact to the resumed step',
    async () => {
      const state = { ...STATE, usage: USAGE };
      h.step.impl = (i) =>
        Promise.resolve(
          i.resume === undefined
            ? { kind: 'awaiting_approval', approvalIds: ['AP'], state }
            : { kind: 'replied', replyEventId: 'R' },
        );
      const handle = await h.start();
      await handle.signal('approvalResolved', { approvalId: 'AP', approved: true });
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs[1]?.resume).toMatchObject({ usage: USAGE });
      expect(h.step.inputs[1]?.resume).toEqual(state);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'passes the usage of an agent_messages-suspended step intact to the resumed step',
    async () => {
      const state = { ...STATE, usage: USAGE };
      h.step.impl = (i) =>
        Promise.resolve(
          i.resume === undefined
            ? { kind: 'agent_messages', calls: [CALL], approvalIds: [], state }
            : { kind: 'replied', replyEventId: 'R' },
        );
      expect(await h.run(false)).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs[1]?.resume).toMatchObject({ usage: USAGE });
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'resumes after the wait timeout without a signal',
    async () => {
      h.step.impl = awaitThenReply(['AP']);
      const handle = await h.start();
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs).toHaveLength(2);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'fails an unattended task with approval_expired when no decision arrives',
    async () => {
      h.step.impl = awaitThenReply(['AP']);
      const handle = await h.start(true);
      await expect(handle.result()).rejects.toThrow();
      expect(h.step.inputs).toHaveLength(1);
      expect(h.step.inputs[0]?.unattended).toBe(true);
      expect(h.calls).toContain('status:awaiting_approval');
      expect(h.calls).toContain('status:failed');
      expect(h.events.at(-1)?.type).toBe('task.failed');
      expect(h.events.at(-1)?.payload).toMatchObject({
        agentId: 'A',
        error: 'approval_expired',
        code: 'unknown',
      });
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'resumes an unattended task when the approval is answered in time',
    async () => {
      h.step.impl = awaitThenReply(['AP']);
      const handle = await h.start(true);
      await handle.signal('approvalResolved', { approvalId: 'AP', approved: true });
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs).toHaveLength(2);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'fails with task.failed after too many waits',
    async () => {
      h.step.impl = () => awaiting(['AP']);
      const handle = await h.start();
      await expect(handle.result()).rejects.toThrow();
      expect(h.step.inputs).toHaveLength(9);
      expect(h.events.at(-1)?.type).toBe('task.failed');
      expect(h.events.at(-1)?.payload).toMatchObject({ error: 'too_many_approval_waits' });
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'ignores duplicate signals',
    async () => {
      h.step.impl = awaitThenReply(['AP']);
      const handle = await h.start();
      await handle.signal('approvalResolved', { approvalId: 'AP', approved: true });
      await handle.signal('approvalResolved', { approvalId: 'AP', approved: false });
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs).toHaveLength(2);
    },
    SERVER_TIMEOUT_MS,
  );

  it.each([
    ['a reply', { kind: 'replied', replyEventId: 'R' }, {}, { replyEventId: 'R' }],
    ['a silent end, delivering nothing', { kind: 'silent' }, { channel: CHANNEL }, {}],
  ])(
    'runs the happy path in order to %s',
    async (_end, result, extra, returned) => {
      h.step.impl = () => Promise.resolve(result);
      expect(await h.run(false, false, extra)).toEqual(returned);
      expect(h.calls).toEqual([
        'status:running',
        'buildContext',
        'runAgentStep',
        'status:done',
        'event:task.completed',
      ]);
      expect(h.events.at(-1)?.payload).toEqual({ taskId: 'T', threadId: 'TH', ...returned });
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'passes the pinned model to runAgentStep',
    async () => {
      const handle = await h.start();
      await handle.result();
      expect(h.step.inputs[0]?.model).toEqual({ provider: 'openai', id: 'gpt-x' });
      // buildContext receives the task's text to rank memory by.
      const built = activityInput(await handle.fetchHistory(), 'buildContext');
      expect(built).toMatchObject({ query: 'hello' });
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'hands the model step exactly the tools buildContext returned (empty with the catalog off)',
    async () => {
      await h.run(false);
      expect(h.step.inputs[0]?.tools).toStrictEqual([]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'runs with a context that has no self or teammates (in-flight replay shape)',
    async () => {
      expect(await h.run(false)).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs[0]?.context).toEqual({ turns: [], memoryItems: [] });
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'passes self and teammates through to runAgentStep',
    async () => {
      h.roster.self = { handle: 'coord', title: 'Coordinator' };
      h.roster.teammates = [{ handle: 'writer', title: 'Writer', description: 'Drafts' }];
      try {
        await h.run(false);
        expect(h.step.inputs[0]?.context).toMatchObject({
          self: { handle: 'coord', title: 'Coordinator' },
          teammates: [{ handle: 'writer', title: 'Writer', description: 'Drafts' }],
        });
      } finally {
        delete h.roster.self;
        delete h.roster.teammates;
      }
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'emits task.failed when the step fails',
    async () => {
      await expect(h.run(true)).rejects.toThrow();
      expect(h.calls).toContain('status:failed');
      expect(h.events.at(-1)?.type).toBe('task.failed');
      expect(h.events.at(-1)?.payload).toMatchObject({
        taskId: 'T',
        threadId: 'TH',
        agentId: 'A',
        code: 'unknown',
      });
    },
    SERVER_TIMEOUT_MS,
  );

  it.each([
    ['Unavailable', 'provider'],
    ['Unauthenticated', 'auth'],
  ])(
    'carries the reason code of a model gateway %s failure through Temporal',
    async (gatewayCode, code) => {
      h.step.impl = () =>
        Promise.reject(
          ApplicationFailure.create({
            message: `[${gatewayCode}] model gateway failure`,
            type: WORKER_FAILURE_TYPES.modelGateway,
            nonRetryable: true,
            details: [{ [MODEL_GATEWAY_CODE_DETAIL]: gatewayCode }],
          }),
        );
      await expect(h.run(false)).rejects.toThrow();
      expect(h.events.at(-1)?.type).toBe('task.failed');
      expect(h.events.at(-1)?.payload).toMatchObject({ code });
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'carries the auth reason code when no model provider is connected',
    async () => {
      h.step.impl = () =>
        Promise.reject(
          ApplicationFailure.nonRetryable(
            'provider_not_connected',
            WORKER_FAILURE_TYPES.modelProviderNotConnected,
          ),
        );
      await expect(h.run(false)).rejects.toThrow();
      expect(h.events.at(-1)?.payload).toMatchObject({
        code: 'auth',
        agentId: 'A',
        error: 'provider_not_connected',
      });
    },
    SERVER_TIMEOUT_MS,
  );
});
