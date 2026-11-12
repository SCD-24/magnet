import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { fakePool } from '@magnet/db/testing';
import { createRuntimeActivities } from './activities.js';
import type { DescribedTool, RuntimeActivityDeps, ToolRef } from './activities.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';

const pool = {
  connect: () =>
    Promise.resolve({ query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn() }),
} as unknown as pg.Pool;

const memory = {
  buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [] }),
};

/** Fake tool catalog: describes exactly the (tool, action) pairs the refs name. */
const CATALOG: DescribedTool[] = ['send', 'read', 'archive'].map((action) => ({
  modelName: `mail_${action}`,
  toolId: 'MAIL',
  version: 1,
  action,
  toolRef: `MAIL@1#${action}`,
  description: action,
  inputSchemaJson: '{"type":"object"}',
  destination: 'dest',
  credentialHandle: 'h',
}));

function fakeCatalog(): NonNullable<RuntimeActivityDeps['tools']> {
  return {
    describeTools: vi.fn(({ refs }: { refs: ToolRef[] }) =>
      Promise.resolve({
        tools: CATALOG.filter((t) =>
          refs.some((r) => r.toolId === t.toolId && r.actions.includes(t.action)),
        ),
      }),
    ),
  };
}

/** An agent whose registry spec.tools can be replaced between turns (a SetAgentTools). */
function mutableAgent(initial: ToolRef[]) {
  let tools = initial;
  return {
    set(next: ToolRef[]): void {
      tools = next;
    },
    client: {
      getAgent: vi.fn(() => Promise.resolve({ instructions: 'i', modelClass: 'triage', tools })),
      resolveHandle: vi.fn(),
    },
  };
}

const guard = {} as unknown as NonNullable<RuntimeActivityDeps['guard']>;

describe('buildContext after a SetAgentTools change', () => {
  it('offers exactly the newly allowed actions on the next call', async () => {
    const agent = mutableAgent([{ toolId: 'MAIL', version: 1, actions: ['send', 'read'] }]);
    const acts = createRuntimeActivities({
      pool,
      memory,
      agents: agent.client,
      tools: fakeCatalog(),
    });
    const before = await acts.buildContext({ userId: USER, agentId: AGENT, threadId: THREAD });
    expect(before.tools.map((t) => t.toolRef)).toEqual(['MAIL@1#send', 'MAIL@1#read']);

    agent.set([{ toolId: 'MAIL', version: 1, actions: ['archive'] }]);
    const after = await acts.buildContext({ userId: USER, agentId: AGENT, threadId: THREAD });
    expect(after.tools.map((t) => t.toolRef)).toEqual(['MAIL@1#archive']);
  });

  it('removes every catalog tool for tools: [] and keeps send_agent_message when messaging is on', async () => {
    const agent = mutableAgent([{ toolId: 'MAIL', version: 1, actions: ['send'] }]);
    const catalog = fakeCatalog();
    const acts = createRuntimeActivities({
      pool,
      memory,
      agents: agent.client,
      tools: catalog,
      guard,
    });
    const before = await acts.buildContext({ userId: USER, agentId: AGENT, threadId: THREAD });
    expect(before.tools.map((t) => t.action)).toEqual(['send', 'send_agent_message']);

    agent.set([]);
    vi.mocked(catalog.describeTools).mockClear();
    const after = await acts.buildContext({ userId: USER, agentId: AGENT, threadId: THREAD });
    expect(catalog.describeTools).not.toHaveBeenCalled();
    expect(after.tools.map((t) => t.action)).toEqual(['send_agent_message']);
  });

  it('offers no tools at all for tools: [] when messaging is not configured', async () => {
    const agent = mutableAgent([]);
    const acts = createRuntimeActivities({
      pool,
      memory,
      agents: agent.client,
      tools: fakeCatalog(),
    });
    const out = await acts.buildContext({ userId: USER, agentId: AGENT, threadId: THREAD });
    expect(out.tools).toEqual([]);
  });
});

describe('buildContext with the tool catalog unavailable', () => {
  it('runs the turn without catalog tools and asks the catalog again next turn', async () => {
    const agent = mutableAgent([{ toolId: 'MAIL', version: 1, actions: ['send'] }]);
    const catalog = fakeCatalog();
    vi.mocked(catalog.describeTools).mockRejectedValueOnce(
      new Error('[unavailable] connect ECONNREFUSED'),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const acts = createRuntimeActivities({
      pool,
      memory,
      agents: agent.client,
      tools: catalog,
      guard,
    });
    const down = await acts.buildContext({ userId: USER, agentId: AGENT, threadId: THREAD });
    expect(down.tools.map((t) => t.action)).toEqual(['send_agent_message']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('tool catalog unavailable'));
    warn.mockRestore();

    const up = await acts.buildContext({ userId: USER, agentId: AGENT, threadId: THREAD });
    expect(catalog.describeTools).toHaveBeenCalledTimes(2);
    expect(up.tools.map((t) => t.action)).toEqual(['send', 'send_agent_message']);
  });
});

describe('buildContext messaging flag', () => {
  const run = async (extra: Partial<RuntimeActivityDeps>) => {
    const agent = mutableAgent([]);
    const acts = createRuntimeActivities({ pool, memory, agents: agent.client, ...extra });
    return acts.buildContext({ userId: USER, agentId: AGENT, threadId: THREAD });
  };

  it('sets context.messaging when send_agent_message is among the tools', async () => {
    const out = await run({ guard });
    expect(out.tools.map((t) => t.action)).toContain('send_agent_message');
    expect(out.context.messaging).toBe(true);
  });

  it('leaves context.messaging false when the Guard is not wired', async () => {
    const out = await run({});
    expect(out.tools).toEqual([]);
    expect(out.context.messaging).toBe(false);
  });

  it('rejects an unoffered sendAgentMessage as not available', async () => {
    const acts = createRuntimeActivities({ pool, memory, agents: mutableAgent([]).client });
    const res = await acts.sendAgentMessage({
      userId: USER,
      taskId: THREAD,
      senderAgentId: AGENT,
      definitionVersion: 'v1',
      requestId: THREAD,
      input: {},
    });
    expect(res).toEqual({ status: 'rejected', error: 'agent messaging is not available' });
  });
});

describe('buildContext delegate_task', () => {
  const GONE = 'GONE';
  const agentWith = (canDelegateTo: string[]) => ({
    getAgent: vi.fn(({ agentId }: { agentId: string }) => {
      if (agentId === GONE) return Promise.reject(new Error('not found'));
      return Promise.resolve({
        instructions: 'i',
        modelClass: 'triage',
        handle: `@${agentId}`,
        canDelegateTo,
      });
    }),
    resolveHandle: vi.fn(),
  });
  const run = async (canDelegateTo: string[], extra: Partial<RuntimeActivityDeps> = { guard }) => {
    const acts = createRuntimeActivities({
      pool,
      memory,
      agents: agentWith(canDelegateTo),
      ...extra,
    });
    return acts.buildContext({ userId: USER, agentId: AGENT, threadId: THREAD });
  };

  it('offers the tool and the resolved handles, skipping targets that no longer resolve', async () => {
    const out = await run(['a', GONE, 'b']);
    expect(out.tools.map((t) => t.toolRef)).toContain('magnet.delegate');
    expect(out.context.delegation).toEqual({ handles: ['@a', '@b'] });
  });

  it('does not offer it with no targets', async () => {
    const out = await run([]);
    expect(out.tools.map((t) => t.action)).not.toContain('delegate_task');
    expect(out.context.delegation).toBeUndefined();
  });

  it('does not offer it when every target is gone', async () => {
    const out = await run([GONE]);
    expect(out.context.delegation).toBeUndefined();
  });

  it('does not offer it without the Guard', async () => {
    const out = await run(['a'], {});
    expect(out.tools).toEqual([]);
    expect(out.context.delegation).toBeUndefined();
  });

  /** Rows of a room whose current lead is `lead`, with AGENT and the members 'a' and 'b'. */
  const roomRowsLedBy = (text: string, lead: string) => {
    if (text.includes('FROM runtime.room WHERE')) {
      return [{ lead_agent_id: lead, archived_at: null }];
    }
    if (text.includes('FROM runtime.room_member')) {
      return [AGENT, 'a', 'b'].map((agent_id) => ({ agent_id, wake: 'mention' }));
    }
    return [];
  };
  const roomPool = (lead: string) =>
    fakePool({ handler: (text) => roomRowsLedBy(text, lead) }).pool;

  it('offers the room lead the other members, whatever its delegation targets', async () => {
    const out = await run(['z'], { guard, pool: roomPool(AGENT) });
    expect(out.tools.map((t) => t.action)).toContain('delegate_task');
    expect(out.tools.map((t) => t.action)).not.toContain('send_agent_message');
    expect(out.context.delegation).toEqual({ handles: ['@a', '@b'] });
  });

  it.each([
    ['to a member who is not the lead', { guard, pool: roomPool('a') }],
    ['to the room lead without the Guard', { pool: roomPool(AGENT) }],
  ])('does not offer it in a room %s', async (_why, extra) => {
    const out = await run(['a'], extra);
    expect(out.tools.map((t) => t.action)).not.toContain('delegate_task');
    expect(out.context.delegation).toBeUndefined();
  });

  it('does not offer it to a task delegated from a room', async () => {
    const PARENT = 'PARENT';
    const fromRoom = fakePool({
      handler: (text, params) => {
        if (text.startsWith('SELECT parent_task_id')) return [{ parent: PARENT }];
        if (text.includes("'task.created'") && params[0] === PARENT) return [{ room_id: 'R' }];
        return [];
      },
    }).pool;
    const acts = createRuntimeActivities({
      pool: fromRoom,
      memory,
      agents: agentWith(['a']),
      guard,
    });
    const out = await acts.buildContext({
      userId: USER,
      agentId: AGENT,
      threadId: THREAD,
      taskId: 'T',
    });
    expect(out.tools.map((t) => t.action)).not.toContain('delegate_task');
    expect(out.context.delegation).toBeUndefined();
  });

  it('offers and accepts the same members for a room task without a chain', async () => {
    // A keep-awake check task: its task.created thread is the room, its correlation_id is NULL.
    const check = fakePool({
      handler: (text) => {
        if (text.includes("'task.created'")) {
          return text.includes('correlation_id IS NOT NULL') ? [] : [{ room_id: THREAD }];
        }
        if (text.includes('t.delegation_depth')) {
          return [{ hop: 0, correlation_id: null, delegation_depth: 0, thread_id: THREAD }];
        }
        return roomRowsLedBy(text, AGENT);
      },
    }).pool;
    const agents = agentWith(['z']);
    agents.resolveHandle.mockImplementation(({ handle }: { handle: string }) =>
      Promise.resolve({ id: handle.replace(/^@/, '') }),
    );
    const acts = createRuntimeActivities({ pool: check, memory, agents, guard });
    const ids = { userId: USER, taskId: 'T' };
    const out = await acts.buildContext({ ...ids, agentId: AGENT, threadId: THREAD });
    expect(out.context.delegation).toEqual({ handles: ['@a', '@b'] });
    const res = await acts.prepareDelegation?.({
      ...{ ...ids, senderAgentId: AGENT, definitionVersion: '1', requestId: 'R' },
      ...{ threadId: THREAD, input: { recipient: '@z', task: 't' } },
    });
    expect(res).toEqual({
      status: 'rejected',
      error: expect.stringMatching(/^room_delegate_not_member:/),
    });
  });

  it('registers both delegation activities, rejecting when unwired', async () => {
    const wired = createRuntimeActivities({ pool, memory, agents: agentWith([]), guard });
    expect(wired.prepareDelegation).toBeTypeOf('function');
    expect(wired.collectDelegationResult).toBeTypeOf('function');
    const bare = createRuntimeActivities({ pool, memory, agents: agentWith([]) });
    await expect(bare.prepareDelegation?.({} as never)).resolves.toEqual({
      status: 'rejected',
      error: 'delegation is not available',
    });
  });
});
