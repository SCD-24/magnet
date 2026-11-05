import { Code, ConnectError } from '@connectrpc/connect';
import {
  AGENT_RUNTIME_QUEUE,
  attachmentRefSchema,
  TASK_WORKFLOW_NAME,
  workflowIdFor,
} from '@magnet/runtime-contracts';
import { createLogger } from '@magnet/service-kit';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { describe, expect, it, vi } from 'vitest';
import { fakePool } from '@magnet/db/testing';
import { ATTACHMENT_ONLY_GOAL, ATTACHMENT_ONLY_USER_TEXT } from './attachment-chain.js';
import type { ChannelTaskInput } from './delivery-types.js';
import { createSubscriber } from './subscriber.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const TARGET = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const EVENT = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const logger = createLogger('test', 'silent');

function setup(
  payload: object,
  start = vi.fn().mockResolvedValue({}),
  archived: { agentId?: boolean; handles?: string[]; defaultAgent?: boolean } = {},
) {
  const rows = [{ id: EVENT, user_id: USER, payload }];
  const { pool, calls } = fakePool({
    handler: (text) => {
      if (text.includes('FROM event_log.event')) return rows;
      if (text.startsWith('INSERT INTO runtime.task')) return [{ id: TASK }];
      return [];
    },
  });
  const notFound = (): Promise<never> => Promise.reject(new ConnectError('x', Code.NotFound));
  const agents = {
    // The registry answers NotFound for an archived agent, exactly as for an unknown one.
    getAgent: vi.fn(() =>
      archived.agentId === true ? notFound() : Promise.resolve({ id: 'byTarget' }),
    ),
    resolveHandle: vi.fn((r: { handle: string }) =>
      r.handle === 'ghost' || archived.handles?.includes(r.handle) === true
        ? notFound()
        : Promise.resolve({ id: `h-${r.handle}` }),
    ),
    getDefaultAgent: vi.fn(() =>
      archived.defaultAgent === true ? notFound() : Promise.resolve({ id: 'default' }),
    ),
  };
  const sub = createSubscriber({
    pool,
    listenClientFactory: () => Promise.reject(new Error('unused')),
    agents,
    temporal: { workflow: { start } },
    logger,
    newId: () => TASK,
  });
  const createdEvents = (): number =>
    calls.filter((c) => c.sql.includes('INSERT INTO event_log.event')).length;
  return {
    sub,
    agents,
    start,
    createdEvents,
    taskGoals: (): unknown[] =>
      calls.filter((c) => c.sql.startsWith('INSERT INTO runtime.task')).map((c) => c.params?.[2]),
    get sql(): string[] {
      return calls.map((c) => c.sql);
    },
    taskInsert: () => calls.find((c) => c.sql.startsWith('INSERT INTO runtime.task')),
  };
}

describe('subscriber routing', () => {
  it('prefers targetAgentId over mentions and default', async () => {
    const t = setup({ threadId: THREAD, text: 'hi', targetAgentId: TARGET, mentions: ['a'] });
    await t.sub.drain();
    expect(t.agents.getAgent).toHaveBeenCalled();
    expect(t.agents.resolveHandle).not.toHaveBeenCalled();
    expect(t.agents.getDefaultAgent).not.toHaveBeenCalled();
    expect(t.start).toHaveBeenCalledTimes(1);
    expect(t.createdEvents()).toBe(1);
  });

  it('routes mentions, skipping unknown handles', async () => {
    const t = setup({ threadId: THREAD, text: 'hi', mentions: ['a', 'ghost'] });
    await t.sub.drain();
    expect(t.agents.resolveHandle).toHaveBeenCalledTimes(2);
    expect(t.agents.getDefaultAgent).not.toHaveBeenCalled();
    expect(t.start).toHaveBeenCalledTimes(1);
  });

  it('falls back to the default agent', async () => {
    const t = setup({ threadId: THREAD, text: 'hi' });
    await t.sub.drain();
    expect(t.agents.getDefaultAgent).toHaveBeenCalledTimes(1);
    expect(t.start).toHaveBeenCalledTimes(1);
  });

  it('starts the task workflow with the routed input', async () => {
    const t = setup({ threadId: THREAD, text: 'hi' });
    await t.sub.drain();
    const expected: ChannelTaskInput = {
      taskId: TASK,
      userId: USER,
      ownerAgentId: 'default',
      threadId: THREAD,
      sourceEventId: EVENT,
      mode: 'normal',
      userText: 'hi',
    };
    expect(t.start).toHaveBeenCalledWith(
      TASK_WORKFLOW_NAME,
      expect.objectContaining({
        taskQueue: AGENT_RUNTIME_QUEUE,
        workflowId: workflowIdFor(TASK),
        args: [expected],
      }),
    );
  });

  it('ignores WorkflowExecutionAlreadyStartedError and advances the cursor', async () => {
    const start = vi
      .fn()
      .mockRejectedValue(new WorkflowExecutionAlreadyStartedError('dup', 'task-x', 'taskWorkflow'));
    const t = setup({ threadId: THREAD, text: 'hi' }, start);
    await t.sub.drain();
    expect(start).toHaveBeenCalledTimes(1);
    expect(t.sql.some((s) => s.includes('runtime.subscription_cursor (name'))).toBe(true);
  });

  it('carries the channel origin into the workflow input', async () => {
    const channel = { kind: 'slack', conversationRef: 'C1', externalUserId: 'U1' };
    const t = setup({ threadId: THREAD, text: 'hi', channel });
    await t.sub.drain();
    const opts = t.start.mock.calls[0]?.[1] as { args: [{ channel?: unknown }] };
    expect(opts.args[0].channel).toEqual(channel);
  });

  it('omits the channel key for web events', async () => {
    const t = setup({ threadId: THREAD, text: 'hi' });
    await t.sub.drain();
    const opts = t.start.mock.calls[0]?.[1] as { args: [object] };
    expect('channel' in opts.args[0]).toBe(false);
  });

  it('starts no task for a targetAgentId that is archived', async () => {
    const t = setup({ threadId: THREAD, text: 'hi', targetAgentId: TARGET }, undefined, {
      agentId: true,
    });
    await t.sub.drain();
    expect(t.agents.getAgent).toHaveBeenCalledTimes(1);
    expect(t.start).not.toHaveBeenCalled();
    expect(t.createdEvents()).toBe(0);
  });

  it('starts no task for an @mention of an archived agent but still routes the others', async () => {
    const only = setup({ threadId: THREAD, text: 'hi', mentions: ['gone'] }, undefined, {
      handles: ['gone'],
    });
    await only.sub.drain();
    expect(only.start).not.toHaveBeenCalled();
    expect(only.agents.getDefaultAgent).not.toHaveBeenCalled();
    const mixed = setup({ threadId: THREAD, text: 'hi', mentions: ['gone', 'a'] }, undefined, {
      handles: ['gone'],
    });
    await mixed.sub.drain();
    expect(mixed.start).toHaveBeenCalledTimes(1);
  });

  it('starts no task when the default agent is archived', async () => {
    const t = setup({ threadId: THREAD, text: 'hi' }, undefined, { defaultAgent: true });
    await t.sub.drain();
    expect(t.start).not.toHaveBeenCalled();
  });

  it('starts a direct-chat run at the message event and leaves correlation, hop and cap alone', async () => {
    const t = setup({ threadId: THREAD, text: 'hi' });
    await t.sub.drain();
    const params = t.taskInsert()?.params ?? [];
    // [..., requestedBy, hop, correlationId, definitionVersion, inheritedTaint, runId]
    expect(params.slice(6, 8)).toEqual(['user', 0]);
    expect(params[8]).toBeNull();
    expect(params[11]).toBe(EVENT);
    expect(t.sql.some((s) => s.includes('pg_advisory_xact_lock'))).toBe(false);
    expect(t.sql.some((s) => s.startsWith('SELECT run_id'))).toBe(false);
  });

  it('skips invalid payloads without starting workflows', async () => {
    const t = setup({ nope: true });
    await t.sub.drain();
    expect(t.start).not.toHaveBeenCalled();
  });

  describe('attachments', () => {
    const ref = attachmentRefSchema.parse({
      path: 'uploads/secret-plan.pdf',
      version: 1,
      sha256: 'c'.repeat(64),
      name: 'secret-plan.pdf',
      mediaType: 'application/pdf',
      size: 10,
    });
    const startedInput = (t: ReturnType<typeof setup>) =>
      (t.start.mock.calls[0]?.[1] as { args: [ChannelTaskInput] }).args[0];

    it('carries the references into the input, with a goal that names no file and no taint', async () => {
      const t = setup({ threadId: THREAD, text: 'summarise', attachments: [ref] });
      await t.sub.drain();
      expect(startedInput(t).attachments).toEqual([ref]);
      expect(startedInput(t)).not.toHaveProperty('taint');
      expect(t.taskGoals()).toEqual(['summarise']);
    });

    it('runs an attachment-only message with the fixed goal and user text', async () => {
      const t = setup({ threadId: THREAD, text: '', attachments: [ref] });
      await t.sub.drain();
      expect(startedInput(t)).toMatchObject({
        userText: ATTACHMENT_ONLY_USER_TEXT,
        attachments: [ref],
      });
      expect(t.taskGoals()).toEqual([ATTACHMENT_ONLY_GOAL]);
      expect(JSON.stringify(t.taskGoals())).not.toContain('secret-plan');
    });

    it('omits the attachments key when the message has none', async () => {
      const t = setup({ threadId: THREAD, text: 'hi', attachments: [] });
      await t.sub.drain();
      expect(startedInput(t)).not.toHaveProperty('attachments');
    });
  });
});
