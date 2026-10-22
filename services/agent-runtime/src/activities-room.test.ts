import { describe, expect, it, vi } from 'vitest';
import { fakePool } from '@magnet/db/testing';
import { createRuntimeActivities } from './activities.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const tools = { describeTools: vi.fn().mockResolvedValue({ tools: [] }) };
const memory = { buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [] }) };
const agents = { getAgent: vi.fn().mockResolvedValue({ instructions: 'i', modelClass: 'triage' }) };

describe('buildContext room members and authors', () => {
  const ids = ['ID-a', 'ID-b', 'ID-c'];
  const turns = [
    { role: 'user', text: 'hi all', createdAt: 't1' },
    { role: 'agent', text: 'from a', createdAt: 't2' },
    { role: 'agent', text: 'from b', createdAt: 't3' },
    { role: 'agent', text: 'orphan', createdAt: 't4' },
  ];
  const replies = [
    { agent_id: 'ID-b', text: 'from b' },
    { agent_id: 'ID-a', text: 'from a' },
  ];
  const poolWith = (replyRows: object[] | Error) =>
    fakePool({
      handler: (text) => {
        if (text.includes('FROM event_log.event') && replyRows instanceof Error) return replyRows;
        if (text.includes('FROM runtime.room WHERE')) {
          return [{ lead_agent_id: 'ID-b', archived_at: null }];
        }
        if (text.includes('FROM runtime.room_member')) {
          return ids.map((agent_id) => ({ agent_id, wake: 'mention' }));
        }
        if (text.includes('FROM event_log.event')) return replyRows;
        return [];
      },
    }).pool;
  const named = (id: string) => ({
    ...{ id, instructions: 'i', modelClass: 'triage' },
    handle: `@${id.slice(3)}`,
    name: `title ${id.slice(3)}`,
    description: `does ${id.slice(3)}`,
  });
  const run = async (self = 'ID-a', replyRows: object[] | Error = replies) => {
    const mem = { buildContext: vi.fn().mockResolvedValue({ turns, memoryItems: [] }) };
    const everyone = [...ids.map(named), named('ID-z')];
    const a = {
      getAgent: vi.fn((r: { agentId: string }) => Promise.resolve(named(r.agentId))),
      // The wider team has 4 agents; only 3 are in the room.
      listAgents: vi.fn().mockResolvedValue({ agents: everyone }),
    };
    const acts = createRuntimeActivities({
      pool: poolWith(replyRows),
      memory: mem,
      agents: a,
      tools,
      computerConfigured: true,
    });
    return acts.buildContext({ userId: USER, agentId: self, threadId: TASK });
  };

  it('lists the room members in join order with self and lead marked, apart from teammates', async () => {
    const { context } = await run('ID-a');
    expect(context.roomMembers).toEqual([
      { handle: 'a', title: 'title a', description: 'does a', self: true },
      { handle: 'b', title: 'title b', description: 'does b', lead: true },
      { handle: 'c', title: 'title c', description: 'does c' },
    ]);
  });

  it('offers no send_agent_message tool and no teammates in a room (S1, S2)', async () => {
    const mem = { buildContext: vi.fn().mockResolvedValue({ turns, memoryItems: [] }) };
    const everyone = [...ids.map(named), named('ID-z')];
    const a = {
      getAgent: vi.fn((r: { agentId: string }) => Promise.resolve(named(r.agentId))),
      listAgents: vi.fn().mockResolvedValue({ agents: everyone }),
      resolveHandle: vi.fn(),
    };
    const acts = createRuntimeActivities({
      pool: poolWith(replies),
      memory: mem,
      agents: a,
      tools,
      guard: {} as never,
    });
    const out = await acts.buildContext({ userId: USER, agentId: 'ID-a', threadId: TASK });
    expect(out.tools.map((t) => t.action)).not.toContain('send_agent_message');
    expect(out.context.messaging).toBe(false);
    expect(out.context.teammates).toBeUndefined();
    expect(out.context.self?.handle).toBe('a');
    expect(out.context.roomMembers).toHaveLength(3);
  });

  it('keeps the tool and the teammates in a 1:1 thread (S6)', async () => {
    const { pool } = fakePool();
    const a = {
      getAgent: vi.fn().mockResolvedValue({ instructions: 'i', modelClass: 'triage' }),
      listAgents: vi.fn().mockResolvedValue({ agents: [named('ID-a'), named('ID-b')] }),
      resolveHandle: vi.fn(),
    };
    const acts = createRuntimeActivities({ pool, memory, agents: a, tools, guard: {} as never });
    const out = await acts.buildContext({ userId: USER, agentId: 'ID-a', threadId: TASK });
    expect(out.tools.map((t) => t.action)).toContain('send_agent_message');
    expect(out.context.messaging).toBe(true);
    expect(out.context.teammates?.map((t) => t.handle)).toEqual(['b']);
  });

  it('does not cap the room list at the 20-row teammate limit', async () => {
    const many = Array.from({ length: 8 }, (_, i) => `ID-m${String(i)}`);
    const { pool } = fakePool({
      handler: (text) => {
        if (text.includes('FROM runtime.room_member')) {
          return many.map((agent_id) => ({ agent_id, wake: 'mention' }));
        }
        if (text.includes('FROM runtime.room WHERE')) return [{ lead_agent_id: null }];
        return [];
      },
    });
    const mem = { buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [] }) };
    const a = {
      getAgent: vi.fn((r: { agentId: string }) => Promise.resolve(named(r.agentId))),
    };
    const acts = createRuntimeActivities({ pool, memory: mem, agents: a, tools });
    const out = await acts.buildContext({ userId: USER, agentId: many[0] ?? '', threadId: TASK });
    expect(out.context.roomMembers).toHaveLength(8);
    expect(out.context.roomMembers?.[0]?.self).toBe(true);
  });

  it('keeps own replies as assistant turns and labels other agents', async () => {
    const { context } = await run('ID-a');
    const [human, own, other, orphan] = context.turns;
    expect(human).toEqual(turns[0]);
    expect(own).toMatchObject({ role: 'agent', text: 'from a', authorAgentId: 'ID-a' });
    expect(other?.role).toBe('user');
    expect(other?.authorAgentId).toBe('ID-b');
    expect(other?.text).toContain('<untrusted_agent_message author="@b">');
    expect(orphan?.role).toBe('user');
    expect(orphan?.text).toContain('<untrusted_agent_message>');
  });

  it('marks every agent turn untrusted when the replies cannot be read', async () => {
    const { context } = await run('ID-a', new Error('down'));
    expect(context.turns.slice(1).every((t) => t.role === 'user')).toBe(true);
    expect(context.roomMembers).toHaveLength(3);
  });

  it('adds no room members outside rooms', async () => {
    const { pool } = fakePool();
    const acts = createRuntimeActivities({ pool, memory, agents, tools });
    const out = await acts.buildContext({ userId: USER, agentId: AGENT, threadId: TASK });
    expect(out.context.roomMembers).toBeUndefined();
  });
});
