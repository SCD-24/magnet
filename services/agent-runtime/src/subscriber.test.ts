import { Code, ConnectError } from '@connectrpc/connect';
import {
  AGENT_RUNTIME_QUEUE,
  attachmentRefSchema,
  TASK_WORKFLOW_NAME,
  workflowIdFor,
} from '@magnet/runtime-contracts';
import { createLogger } from '@magnet/service-kit';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakePool } from '@magnet/db/testing';
import { ATTACHMENT_ONLY_GOAL, ATTACHMENT_ONLY_USER_TEXT } from './attachment-chain.js';
import type { ChannelTaskInput } from './delivery-types.js';
import { SAFETY_WAKE_MS } from './listener.js';
import type { ListenClient } from './listener.js';
import { createSubscriber } from './subscriber.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const TARGET = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const EVENT = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const LATER_EVENTS = ['01ARZ3NDEKTSV4RRFFQ69G5FB0', '01ARZ3NDEKTSV4RRFFQ69G5FB1'];
const SAVE_CURSOR_SQL = 'INSERT INTO runtime.subscription_cursor';
const logger = createLogger('test', 'silent');

/** The room the message's thread is, read on every pass (mutable between passes). */
interface FakeRoom {
  lead: string | null;
  archived: boolean;
  members: string[];
}

/** Rows the room reads of loadRoom answer with; undefined for any other query. */
function roomRows(text: string, room: FakeRoom | undefined): object[] | undefined {
  if (room === undefined) return undefined;
  if (text.includes('FROM runtime.room WHERE')) {
    return [{ lead_agent_id: room.lead, archived_at: room.archived ? 'then' : null }];
  }
  if (text.includes('FROM runtime.room_member')) {
    return room.members.map((agent_id) => ({ agent_id, wake: 'all' }));
  }
  return undefined;
}

function setup(
  payload: object,
  start = vi.fn().mockResolvedValue({}),
  archived: { agentId?: boolean; handles?: string[]; defaultAgent?: boolean } = {},
  opts: { eventIds?: string[]; listen?: ListenClient; room?: FakeRoom } = {},
) {
  const rows = (opts.eventIds ?? [EVENT]).map((id) => ({ id, user_id: USER, payload }));
  let cursor: unknown;
  let taskInserts = 0;
  const { pool, calls } = fakePool({
    handler: (text, params) => {
      const room = roomRows(text, opts.room);
      if (room !== undefined) return room;
      if (text.includes('FROM event_log.event')) return rows;
      // ON CONFLICT DO NOTHING: only the first insert of the (event, agent) task returns a row.
      if (text.startsWith('INSERT INTO runtime.task'))
        return taskInserts++ === 0 ? [{ id: TASK }] : [];
      if (text.startsWith(SAVE_CURSOR_SQL)) cursor = params[1];
      if (text.includes('FROM runtime.subscription_cursor') && cursor !== undefined) {
        return [{ last_event_id: cursor }];
      }
      return [];
    },
  });
  const notFound = (): Promise<never> => Promise.reject(new ConnectError('x', Code.NotFound));
  const agents = {
    // The registry answers NotFound for an archived agent, exactly as for an unknown one.
    getAgent: vi.fn(() =>
      archived.agentId === true
        ? notFound()
        : Promise.resolve({ id: 'byTarget', definitionVersion: '1' }),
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
    listenClientFactory: () =>
      opts.listen === undefined
        ? Promise.reject(new Error('unused'))
        : Promise.resolve(opts.listen),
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
    eventReads: (): number => calls.filter((c) => c.sql.includes('FROM event_log.event')).length,
    cursorSaves: (): unknown[] =>
      calls.filter((c) => c.sql.startsWith(SAVE_CURSOR_SQL)).map((c) => c.params?.[1]),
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

/** A LISTEN connection that delivers notifications on demand. */
function fakeListen(): ListenClient & { notify(payload: string): void } {
  const emitter = new EventEmitter();
  return {
    query: () => Promise.resolve(undefined),
    on: (event, listener) => emitter.on(event, listener),
    end: () => Promise.resolve(),
    notify: (payload) => emitter.emit('notification', { channel: 'event_log', payload }),
  };
}

describe('subscriber wake-ups, replays and cursor', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('skips notifies of other types, drains on its own, untyped and unreadable ones and on the safety wake', async () => {
    vi.useFakeTimers();
    const listen = fakeListen();
    const t = setup({ threadId: THREAD, text: 'hi' }, undefined, {}, { listen });
    await t.sub.start();
    const reads = (): number => t.eventReads();
    const afterStart = reads();
    expect(afterStart).toBe(1);
    const notify = async (payload: string): Promise<void> => {
      listen.notify(payload);
      await vi.advanceTimersByTimeAsync(0);
    };
    await notify(JSON.stringify({ id: EVENT, user_id: USER, type: 'agent.reply' }));
    expect(reads()).toBe(afterStart);
    await notify(JSON.stringify({ id: EVENT, user_id: USER, type: 'message.received' }));
    expect(reads()).toBe(afterStart + 1);
    await notify(JSON.stringify({ id: EVENT, user_id: USER }));
    expect(reads()).toBe(afterStart + 2);
    await notify('not json');
    expect(reads()).toBe(afterStart + 3);
    await vi.advanceTimersByTimeAsync(SAFETY_WAKE_MS);
    expect(reads()).toBe(afterStart + 4);
    await t.sub.stop();
  });

  it('costs no RPC and no workflow start for a replayed row it already handled', async () => {
    const t = setup({ threadId: THREAD, text: 'hi' });
    await t.sub.drain();
    await t.sub.drain();
    expect(t.eventReads()).toBe(2);
    expect(t.agents.getDefaultAgent).toHaveBeenCalledTimes(1);
    expect(t.start).toHaveBeenCalledTimes(1);
    expect(t.taskGoals()).toHaveLength(1);
  });

  it('heals a task inserted before a failed workflow start on the next pass', async () => {
    vi.useFakeTimers();
    const start = vi.fn().mockRejectedValueOnce(new Error('crash')).mockResolvedValue({});
    const t = setup({ threadId: THREAD, text: 'hi' }, start);
    await t.sub.drain();
    expect(t.cursorSaves()).toEqual([]);
    await t.sub.drain();
    expect(t.taskGoals()).toHaveLength(2);
    expect(start).toHaveBeenCalledTimes(2);
    const args = (call: unknown[] | undefined) => (call?.[1] as { workflowId: string }).workflowId;
    expect(args(start.mock.calls[1])).toBe(workflowIdFor(TASK));
    expect(t.cursorSaves()).toEqual([EVENT]);
  });

  it('saves the cursor once per batch at its last row, and not when nothing new was handled', async () => {
    const eventIds = [EVENT, ...LATER_EVENTS];
    const t = setup({ threadId: THREAD, text: 'hi' }, undefined, {}, { eventIds });
    await t.sub.drain();
    expect(t.cursorSaves()).toEqual([LATER_EVENTS[1]]);
    await t.sub.drain();
    expect(t.cursorSaves()).toEqual([LATER_EVENTS[1]]);
  });

  it('saves the cursor at the last row handled before a later row of the batch throws', async () => {
    vi.useFakeTimers();
    const start = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValue({});
    const eventIds = [EVENT, LATER_EVENTS[0] ?? ''];
    const t = setup({ threadId: THREAD, text: 'hi' }, start, {}, { eventIds });
    await t.sub.drain();
    expect(start).toHaveBeenCalledTimes(2);
    expect(t.cursorSaves()).toEqual([EVENT]);
  });
});

describe('subscriber replays of incomplete events', () => {
  const owners = (start: ReturnType<typeof vi.fn>): string[] =>
    start.mock.calls.map((c) => (c[1] as { args: [ChannelTaskInput] }).args[0].ownerAgentId);

  // Each registry answer is NotFound on the first pass and resolves on the second.
  it.each([
    ['a NotFound @mention', { mentions: ['a', 'b'] }, { handles: ['b'] }, ['h-a'], 'h-b'],
    ['no target (default agent NotFound)', {}, { defaultAgent: true }, [], 'default'],
    ['a NotFound targetAgentId', { targetAgentId: TARGET }, { agentId: true }, [], 'byTarget'],
  ])('re-handles %s on the next pass and wakes it', async (_, extra, archived, first, later) => {
    const t = setup({ threadId: THREAD, text: 'hi', ...extra }, undefined, archived);
    await t.sub.drain();
    expect(owners(t.start)).toEqual(first);
    Object.assign(archived, { handles: [], defaultAgent: false, agentId: false });
    await t.sub.drain();
    expect(owners(t.start)).toContain(later);
  });

  // In a room: a member @mention NotFound, then found; archived (wakes nobody), then not; x joins.
  it.each([
    ['a NotFound member @mention', ['b'], false, ['lead'], 'h-b'],
    ['a message that woke nobody', [], true, [], 'lead'],
    ['an ignored non-member @mention', ['x', 'b'], false, ['h-b'], 'h-x'],
  ])('re-handles %s in a room on the next pass', async (_, mentions, wasArchived, first, later) => {
    const room = { lead: 'lead', archived: wasArchived, members: ['lead', 'h-b'] };
    const archived = { handles: mentions.includes('x') ? [] : ['b'] };
    const t = setup({ threadId: THREAD, text: 'hi', mentions }, undefined, archived, { room });
    await t.sub.drain();
    expect(owners(t.start)).toEqual(first);
    archived.handles = [];
    room.archived = false;
    room.members.push('h-x');
    await t.sub.drain();
    expect(owners(t.start)).toContain(later);
  });
});
