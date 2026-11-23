import { workflowIdFor } from '@magnet/runtime-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelTaskInput } from './delivery-types.js';
import { SAFETY_WAKE_MS } from './listener.js';
import {
  EVENT,
  fakeListen,
  LATER_EVENTS,
  setup,
  TARGET,
  TASK,
  THREAD,
  USER,
} from './subscriber-test-harness.js';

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
