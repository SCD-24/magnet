import {
  AGENT_RUNTIME_QUEUE,
  attachmentRefSchema,
  TASK_WORKFLOW_NAME,
  workflowIdFor,
} from '@magnet/runtime-contracts';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { describe, expect, it, vi } from 'vitest';
import { ATTACHMENT_ONLY_GOAL, ATTACHMENT_ONLY_USER_TEXT } from './attachment-chain.js';
import type { ChannelTaskInput } from './delivery-types.js';
import { EVENT, setup, TARGET, TASK, THREAD, USER } from './subscriber-test-harness.js';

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
      taintComplete: true,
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

  it.each([
    ['a side question', true],
    ['an ordinary message', false],
  ])('flags the task and its task.created event for %s only when side', async (_name, side) => {
    const t = setup({ threadId: THREAD, text: 'hi', side });
    await t.sub.drain();
    const flag = side ? { side: true } : {};
    const options = t.start.mock.calls[0]?.[1] as { args: [ChannelTaskInput] };
    expect(options.args[0].side).toBe(flag.side);
    const created = { taskId: TASK, ownerAgentId: 'default', threadId: THREAD, ...flag };
    expect(t.createdBodies()).toEqual([created]);
  });

  describe('side question in a room', () => {
    const room = { lead: 'lead', archived: false, members: ['lead', 'h-a', 'h-b', TARGET] };
    const side = async (named: object) => {
      const payload = { threadId: THREAD, text: 'hi', side: true, ...named };
      const t = setup(payload, undefined, {}, { room });
      await t.sub.drain();
      return { woken: t.taskOwners(), start: t.start };
    };

    it.each([
      ['its target agent', { targetAgentId: TARGET, mentions: ['a'] }, [TARGET]],
      ['its single mention', { mentions: ['a'] }, ['h-a']],
    ])('wakes only %s', async (_name, named, woken) => {
      expect((await side(named)).woken).toEqual(woken);
    });

    it.each([
      ['nobody is named', {}],
      ['two are named', { mentions: ['a', 'b'] }],
      ['everyone is addressed', { mentions: ['everyone'] }],
      ['the named agent is not a member', { mentions: ['c'] }],
      ['the target is not a member', { targetAgentId: EVENT }],
    ])('wakes nobody, not even the lead, when %s', async (_name, named) => {
      const out = await side(named);
      expect(out.woken).toEqual([]);
      expect(out.start).not.toHaveBeenCalled();
    });
  });

  describe('a room the user paused', () => {
    const PAUSE = '01ARZ3NDEKTSV4RRFFQ69G5FC9';
    const held = (agentId: string) => ({
      roomId: THREAD,
      pauseId: PAUSE,
      sourceEventId: EVENT,
      agentId,
    });

    const room = { lead: 'lead', archived: false, members: ['lead', 'h-a', TARGET] };

    it.each([
      ['a room message', { mentions: ['a'] }],
      ['a side question', { side: true, targetAgentId: TARGET }],
    ])('holds %s: no task, one room.wake_held per agent it wakes', async (_name, extra) => {
      const payload = { threadId: THREAD, text: 'hi', ...extra };
      const open = setup(payload, undefined, {}, { room });
      await open.sub.drain();
      const t = setup(payload, undefined, {}, { room, paused: PAUSE });
      await t.sub.drain();
      expect(t.start).not.toHaveBeenCalled();
      expect(t.taskOwners()).toEqual([]);
      expect(open.taskOwners()).toHaveLength(1);
      expect(t.heldWakes()).toEqual(open.taskOwners().map((a) => held(String(a))));
    });

    it('a failed pause read holds nothing and creates no task; the retry routes the message', async () => {
      let reads = 0;
      const paused = () => {
        reads += 1;
        if (reads === 1) throw new Error('read failed');
        return undefined;
      };
      const t = setup({ threadId: THREAD, text: 'hi' }, undefined, {}, { paused });
      await t.sub.drain();
      expect(t.start).not.toHaveBeenCalled();
      expect(t.heldWakes()).toEqual([]);
      expect(t.cursorSaves()).not.toContain(EVENT);
      await t.sub.drain();
      expect(t.start).toHaveBeenCalledTimes(1);
      expect(t.cursorSaves().at(-1)).toBe(EVENT);
      await t.sub.stop();
    });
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
    // No wake-cap lock; the shared room-pause lock is taken for every insert.
    expect(t.sql.some((s) => s.includes('pg_advisory_xact_lock('))).toBe(false);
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

    it("keeps a paste's source on the task its own message starts", async () => {
      const paste = { ...ref, mediaType: 'text/plain', source: 'paste' as const };
      const t = setup({ threadId: THREAD, text: 'see paste', attachments: [paste] });
      await t.sub.drain();
      expect(startedInput(t).attachments).toEqual([paste]);
    });

    it('omits the attachments key when the message has none', async () => {
      const t = setup({ threadId: THREAD, text: 'hi', attachments: [] });
      await t.sub.drain();
      expect(startedInput(t)).not.toHaveProperty('attachments');
    });
  });
});
