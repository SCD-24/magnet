import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SERVER_TIMEOUT_MS, temporalEnabled } from '../__fixtures__/temporal.js';
import { type Harness, startHarness } from './task-workflow-harness.js';

describe.skipIf(!temporalEnabled)('taskWorkflow send_agent_message taint', () => {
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
    h.send.impl = () => Promise.resolve({ status: 'sent', messageId: 'M', duplicate: false });
  });

  const STATE = { messages: [], pending: [] };
  const call = (extra: object) => ({
    toolUseId: 'TU',
    requestId: 'RQ',
    input: { recipient: 'bob', text: 'hi' },
    ...extra,
  });
  const messagesThenReply = (extra: object) => (i: { resume?: unknown }) =>
    Promise.resolve(
      i.resume === undefined
        ? { kind: 'agent_messages', calls: [call(extra)], approvalIds: [], state: STATE }
        : { kind: 'replied', replyEventId: 'R' },
    );

  it(
    'B3: the call taint is copied from the workflow to sendAgentMessage',
    async () => {
      h.step.impl = messagesThenReply({ taint: ['web'] });
      await h.run(false);
      expect(h.send.inputs).toHaveLength(1);
      expect(h.send.inputs[0]).toMatchObject({ requestId: 'RQ', taint: ['web'] });
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'the call origin reaches sendAgentMessage',
    async () => {
      const origin = [
        { host: 'a.example', firstSeen: '2026-01-01T00:00:00.000Z', via: 'web__fetch' },
      ];
      h.step.impl = messagesThenReply({ taint: ['web'], origin });
      await h.run(false);
      expect(h.send.inputs[0]).toMatchObject({ taint: ['web'], origin });
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'sends an untainted call with an empty taint and an old payload without the key',
    async () => {
      h.step.impl = messagesThenReply({ taint: [] });
      await h.run(false);
      expect(h.send.inputs[0]?.taint ?? []).toEqual([]);
      h.send.inputs.length = 0;
      h.step.impl = messagesThenReply({});
      await h.run(false);
      expect(h.send.inputs[0]?.taint ?? []).toEqual([]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'B3: keeps the taint when the send is retried after an approval',
    async () => {
      h.step.impl = messagesThenReply({ taint: ['web'] });
      h.send.impl = () =>
        Promise.resolve(
          h.send.inputs.length === 1
            ? { status: 'awaiting_approval', approvalId: 'AP' }
            : { status: 'sent', messageId: 'M2', duplicate: false },
        );
      const handle = await h.start();
      await handle.signal('approvalResolved', { approvalId: 'AP', approved: true });
      await handle.result();
      expect(h.send.inputs.map((i) => i.taint)).toEqual([['web'], ['web']]);
    },
    SERVER_TIMEOUT_MS,
  );
});
