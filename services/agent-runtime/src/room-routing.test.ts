import { Code, ConnectError } from '@connectrpc/connect';
import { BROADCAST_HANDLES } from '@magnet/api-contract';
import { createLogger } from '@magnet/service-kit';
import { describe, expect, it, vi } from 'vitest';
import { fakePool } from '@magnet/db/testing';
import {
  ROOM_EVERYONE_HANDLES,
  ROOM_RESERVED_HANDLES,
  resolveReplyTargets,
} from './room-routing.js';
import type { RoutingDeps } from './routing.js';
import { createSubscriber, resolveTargets } from './subscriber.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const EVENT = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const logger = createLogger('test', 'silent');

interface Member {
  agentId: string;
  wake?: string;
}
interface Fixture {
  room?: boolean;
  lead?: string | null;
  members: Member[];
}
interface RoomEvent {
  type: string;
  payload: Record<string, unknown>;
}

const HANDLES: Record<string, string> = {
  a: 'A',
  b: 'B',
  c: 'C',
  d: 'D',
  e: 'E',
  outsider: 'Z',
  'a-1': 'A1',
  'a-2': 'A2',
};

function routingPool(payload: object, fx: Fixture) {
  const roomEvents: RoomEvent[] = [];
  const tasks: { agentId: string; correlationId: string | null }[] = [];
  const run = (text: string, params: unknown[]): unknown[] => {
    if (text.startsWith('SELECT id, user_id, payload')) {
      return [{ id: EVENT, user_id: USER, payload }];
    }
    if (text.includes('FROM runtime.room_member')) {
      return fx.members.map((m) => ({ agent_id: m.agentId, wake: m.wake ?? 'mention' }));
    }
    if (text.includes('FROM runtime.room WHERE')) {
      return fx.room === false ? [] : [{ lead_agent_id: fx.lead ?? null, archived_at: null }];
    }
    if (text.startsWith('INSERT INTO event_log.event') && text.includes('NULL, NULL')) {
      roomEvents.push({
        type: params[1] as string,
        payload: JSON.parse(params[2] as string) as Record<string, unknown>,
      });
    }
    if (text.startsWith('INSERT INTO runtime.task')) {
      tasks.push({ agentId: params[1] as string, correlationId: params[8] as string | null });
      return [{ id: TASK }];
    }
    return [];
  };
  const { pool } = fakePool({ handler: run });
  return { pool, roomEvents, tasks };
}

function agentsStub(): RoutingDeps['agents'] {
  return {
    getAgent: vi.fn().mockResolvedValue({ id: 'byTarget', definitionVersion: '1' }),
    resolveHandle: vi.fn((r: { handle: string }) => {
      const id = HANDLES[r.handle];
      return id === undefined
        ? Promise.reject(new ConnectError('x', Code.NotFound))
        : Promise.resolve({ id });
    }),
    getDefaultAgent: vi.fn().mockResolvedValue({ id: 'default' }),
  };
}

async function route(payload: object, fx: Fixture, roomMaxWakes?: number) {
  const f = routingPool({ threadId: ROOM, text: 'hi', ...payload }, fx);
  const start = vi.fn().mockResolvedValue({});
  const agents = agentsStub();
  const sub = createSubscriber({
    pool: f.pool,
    listenClientFactory: () => Promise.reject(new Error('unused')),
    agents,
    temporal: { workflow: { start } },
    logger,
    newId: () => TASK,
    ...(roomMaxWakes === undefined ? {} : { roomMaxWakes }),
  });
  await sub.drain();
  return { ...f, agents, start };
}

const members = (...ids: string[]): Member[] => ids.map((agentId) => ({ agentId }));

const inputOf = (call: unknown[]): Record<string, unknown> =>
  (call[1] as { args: [Record<string, unknown>] }).args[0];
const taskInput = (start: { mock: { calls: unknown[][] } }): Record<string, unknown> =>
  inputOf(start.mock.calls[0] ?? []);

describe('room wake rules', () => {
  it('wakes only the first-named member and hands the others to alsoNamed', async () => {
    const r = await route({ mentions: ['a', 'b'] }, { members: members('A', 'B', 'C') });
    expect(r.tasks).toEqual([{ agentId: 'A', correlationId: EVENT }]);
    expect(r.start).toHaveBeenCalledTimes(1);
    expect(taskInput(r.start)['alsoNamed']).toEqual(['b']);
    expect(r.roomEvents).toEqual([]);
    expect(r.agents.getDefaultAgent).not.toHaveBeenCalled();
  });

  it('lets mention order decide who wakes', async () => {
    const r = await route({ mentions: ['b', 'a'] }, { members: members('A', 'B') });
    expect(r.tasks.map((t) => t.agentId)).toEqual(['B']);
    expect(taskInput(r.start)['alsoNamed']).toEqual(['a']);
  });

  it('falls through a non-member named first to the next named member', async () => {
    const r = await route({ mentions: ['outsider', 'a', 'b'] }, { members: members('A', 'B') });
    expect(r.tasks.map((t) => t.agentId)).toEqual(['A']);
    expect(taskInput(r.start)['alsoNamed']).toEqual(['b']);
    expect(r.roomEvents.map((e) => e.type)).toEqual(['room.mention_ignored']);
  });

  it('wakes everyone for @everyone beside names, with no alsoNamed', async () => {
    const r = await route(
      { mentions: ['b', 'everyone', 'a'] },
      { members: members('A', 'B', 'C') },
    );
    expect(r.tasks.map((t) => t.agentId)).toEqual(['A', 'B', 'C']);
    expect(r.start).toHaveBeenCalledTimes(3);
    for (const call of r.start.mock.calls) expect(inputOf(call)).not.toHaveProperty('alsoNamed');
  });

  it('sets no alsoNamed when one member, or none, was named', async () => {
    const one = await route({ mentions: ['a'] }, { lead: 'C', members: members('A', 'C') });
    expect(one.tasks.map((t) => t.agentId)).toEqual(['A']);
    expect(taskInput(one.start)).not.toHaveProperty('alsoNamed');
    const none = await route({}, { lead: 'C', members: members('A', 'C') });
    expect(taskInput(none.start)).not.toHaveProperty('alsoNamed');
  });

  it('wakes the lead when nobody is mentioned', async () => {
    const r = await route({}, { lead: 'C', members: members('A', 'B', 'C') });
    expect(r.tasks).toEqual([{ agentId: 'C', correlationId: EVENT }]);
  });

  it('wakes every member (up to the cap) when nobody is mentioned and there is no lead', async () => {
    const r = await route({}, { members: members('A', 'B') });
    expect(r.tasks.map((t) => t.agentId)).toEqual(['A', 'B']);
    expect(r.roomEvents).toEqual([]);
  });

  it('wakes only wake=all members when the mentions named no member and there is no lead', async () => {
    const r = await route(
      { mentions: ['ghost'] },
      { members: [{ agentId: 'A' }, { agentId: 'B', wake: 'all' }] },
    );
    expect(r.tasks.map((t) => t.agentId)).toEqual(['B']);
  });

  it('records room.no_target once when a message wakes nobody', async () => {
    const r = await route({}, { members: [] });
    expect(r.tasks).toEqual([]);
    expect(r.start).not.toHaveBeenCalled();
    expect(r.roomEvents).toEqual([
      { type: 'room.no_target', payload: { roomId: ROOM, eventId: EVENT } },
    ]);
  });

  it('wakes every member for @everyone or @all, capped at 8, ignoring other mentions', async () => {
    const ids = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'];
    const r = await route({ mentions: ['everyone', 'a'] }, { lead: 'C', members: members(...ids) });
    expect(r.tasks.map((t) => t.agentId)).toEqual(ids.slice(0, 8));
    expect(r.roomEvents).toEqual([
      {
        type: 'room.wake_capped',
        payload: { roomId: ROOM, eventId: EVENT, limit: 8, droppedAgentIds: ['I'] },
      },
    ]);
    const all = await route({ mentions: ['ALL'] }, { members: members('A', 'B', 'C', 'D') });
    expect(all.tasks.map((t) => t.agentId)).toEqual(['A', 'B', 'C', 'D']);
    expect(all.roomEvents).toEqual([]);
    expect(all.agents.resolveHandle).not.toHaveBeenCalled();
  });

  it('prefers mentions over the lead and records only real agents that are not members', async () => {
    const r = await route(
      { mentions: ['outsider', 'ghost', 'a'] },
      { lead: 'C', members: members('A', 'C') },
    );
    expect(r.tasks).toEqual([{ agentId: 'A', correlationId: EVENT }]);
    // 'ghost' names no agent, so it is not a mention of anyone and leaves no note.
    expect(r.roomEvents.map((e) => e.type)).toEqual(['room.mention_ignored']);
    expect(r.roomEvents[0]?.payload).toEqual({
      roomId: ROOM,
      eventId: EVENT,
      handle: 'outsider',
      agentId: 'Z',
    });
  });

  it('falls back to the lead when every mention is a non-member', async () => {
    const r = await route({ mentions: ['outsider'] }, { lead: 'C', members: members('A', 'C') });
    expect(r.tasks).toEqual([{ agentId: 'C', correlationId: EVENT }]);
    expect(r.roomEvents.map((e) => e.type)).toEqual(['room.mention_ignored']);
  });

  it('caps wakes at 3 by default and names the dropped members in one room.wake_capped', async () => {
    const r = await route({}, { members: members('A', 'B', 'C', 'D', 'E') });
    expect(r.tasks.map((t) => t.agentId)).toEqual(['A', 'B', 'C']);
    expect(r.roomEvents).toEqual([
      {
        type: 'room.wake_capped',
        payload: { roomId: ROOM, eventId: EVENT, limit: 3, droppedAgentIds: ['D', 'E'] },
      },
    ]);
  });

  it('honours a configured cap', async () => {
    const r = await route({}, { members: members('A', 'B') }, 1);
    expect(r.tasks.map((t) => t.agentId)).toEqual(['A']);
    expect(r.roomEvents[0]?.payload['droppedAgentIds']).toEqual(['B']);
  });

  it('wakes a targetAgentId that is a member and ignores one that is not', async () => {
    const member = await route({ targetAgentId: ROOM }, { members: members(ROOM) });
    expect(member.tasks.map((t) => t.agentId)).toEqual([ROOM]);
    const outsider = await route({ targetAgentId: ROOM }, { lead: 'C', members: members('C') });
    expect(outsider.tasks.map((t) => t.agentId)).toEqual(['C']);
    expect(outsider.roomEvents.map((e) => e.type)).toEqual(['room.mention_ignored']);
  });

  it('wakes nobody for a mention of an archived agent (handle no longer resolves)', async () => {
    // 'ghost' stands for an archived agent: the registry answers NotFound for its handle.
    const r = await route({ mentions: ['ghost'] }, { members: members('A', 'B') });
    expect(r.tasks).toEqual([]);
    expect(r.start).not.toHaveBeenCalled();
    expect(r.roomEvents.map((e) => e.type)).toEqual(['room.no_target']);
  });

  it('records no mention_ignored for a literal @mention or any unknown handle (#358)', async () => {
    const r = await route(
      { mentions: ['mention', 'nobody', 'a'] },
      { lead: 'C', members: members('A', 'C') },
    );
    expect(r.tasks).toEqual([{ agentId: 'A', correlationId: EVENT }]);
    expect(r.roomEvents).toEqual([]);
  });

  it('records mention_ignored with the agent id for a real agent that left the room', async () => {
    const r = await route({ mentions: ['outsider', 'a'] }, { members: members('A') });
    expect(r.tasks.map((t) => t.agentId)).toEqual(['A']);
    expect(r.roomEvents).toEqual([
      {
        type: 'room.mention_ignored',
        payload: { roomId: ROOM, eventId: EVENT, handle: 'outsider', agentId: 'Z' },
      },
    ]);
  });

  it('starts every woken agent at once: three slow starts take about the slowest, not the sum', async () => {
    const f = routingPool(
      { threadId: ROOM, text: 'hi', mentions: ['everyone'] },
      { members: members('A', 'B', 'C') },
    );
    const DELAY_MS = 150;
    const start = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, DELAY_MS));
      return {};
    });
    vi.useFakeTimers();
    try {
      const sub = createSubscriber({
        pool: f.pool,
        listenClientFactory: () => Promise.reject(new Error('unused')),
        agents: agentsStub(),
        temporal: { workflow: { start } },
        logger,
        newId: () => TASK,
      });
      const drained = sub.drain();
      // No timer has advanced: all three starts must already be in flight (sequential would stall at 1).
      for (let i = 0; i < 100 && start.mock.calls.length < 3; i++) {
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(start).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(DELAY_MS);
      await drained;
      expect(start).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes nobody and records nothing for @here, in any case, even with a lead', async () => {
    for (const handle of ['here', 'HERE']) {
      const r = await route({ mentions: [handle] }, { lead: 'C', members: members('A', 'C') });
      expect(r.tasks).toEqual([]);
      expect(r.start).not.toHaveBeenCalled();
      expect(r.roomEvents).toEqual([]);
      expect(r.agents.resolveHandle).not.toHaveBeenCalled();
    }
  });

  it('still wakes a real mention that sits beside @here, and never looks @here up', async () => {
    const r = await route({ mentions: ['here', 'a'] }, { lead: 'C', members: members('A', 'C') });
    expect(r.tasks).toEqual([{ agentId: 'A', correlationId: EVENT }]);
    expect(r.roomEvents).toEqual([]);
    expect(r.agents.resolveHandle).toHaveBeenCalledTimes(1);
  });

  it('pins the router handle sets to the api-contract constants', () => {
    expect(ROOM_RESERVED_HANDLES).toEqual(new Set(BROADCAST_HANDLES));
    expect(ROOM_EVERYONE_HANDLES).toEqual(new Set(['everyone', 'all']));
    expect(ROOM_EVERYONE_HANDLES.has('here')).toBe(false);
  });

  it('keeps non-room threads on the existing rules with a null correlation id', async () => {
    const r = await route({ mentions: ['a', 'ghost'] }, { room: false, members: [] });
    expect(r.tasks).toEqual([{ agentId: 'A', correlationId: null }]);
    expect(r.roomEvents).toEqual([]);
  });
});

describe('resolveReplyTargets', () => {
  const reply = (
    text: string,
    roster: { agentId: string; wake: string }[] = [{ agentId: 'A', wake: 'mention' }],
    senderAgentId = 'S',
  ) =>
    resolveReplyTargets(
      { pool: fakePool({ handler: () => [] }).pool, newId: () => TASK } as unknown as RoutingDeps,
      USER,
      { senderAgentId, text },
      {
        room: {
          id: ROOM,
          leadAgentId: null,
          archived: false,
          members: roster,
        },
        eventId: EVENT,
      },
      async (h) => HANDLES[h],
    );

  it('ignores @here and @HERE but wakes a real member beside them', async () => {
    expect(await reply('hi @here and @HERE')).toEqual([]);
    expect(await reply('@here ping @a')).toEqual(['A']);
  });

  it('reads a non-breaking hyphen (U+2011) in a handle as the ASCII hyphen', async () => {
    const roster = [
      { agentId: 'A1', wake: 'mention' },
      { agentId: 'A2', wake: 'mention' },
    ];
    expect(await reply('@a\u20112 hello', roster, 'A1')).toEqual(['A2']);
  });

  it('keeps an em dash after a handle as a separator, not a hyphen', async () => {
    const roster = [
      { agentId: 'A1', wake: 'mention' },
      { agentId: 'A2', wake: 'mention' },
    ];
    expect(await reply('@a-2—thanks', roster, 'A1')).toEqual(['A2']);
  });
  it('wakes nobody for a fenced, inline-code or quoted mention; a plain one still wakes', async () => {
    const texts = ['```\n@a\n```', 'run `@a` now', '> @a asked', '> @a asked\n@a done'];
    expect(await Promise.all(texts.map((t) => reply(t)))).toEqual([[], [], [], ['A']]);
  });
});

describe('resolveTargets outside rooms', () => {
  const deps = (): RoutingDeps => ({
    pool: routingPool({}, { room: false, members: [] }).pool,
    agents: agentsStub(),
    temporal: { workflow: { start: vi.fn() } },
    logger,
    newId: () => TASK,
  });
  const base = { threadId: ROOM, text: 'hi', mentions: [] as string[] };

  it('prefers targetAgentId, then mentions, then the default agent', async () => {
    const targetsOf = async (payload: typeof base & { targetAgentId?: string }) =>
      (await resolveTargets(deps(), USER, payload)).targets;
    expect(await targetsOf({ ...base, targetAgentId: ROOM })).toEqual(['byTarget']);
    expect(await targetsOf({ ...base, mentions: ['a', 'a', 'ghost'] })).toEqual(['A']);
    expect(await targetsOf(base)).toEqual(['default']);
  });
});
