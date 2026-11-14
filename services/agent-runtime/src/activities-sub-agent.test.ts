import { SPAWN_SUBAGENT_TOOL_NAME } from '@magnet/runtime-contracts';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { createRuntimeActivities } from './activities.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';

const memory = {
  buildContext: vi.fn().mockResolvedValue({
    turns: [{ role: 'user', text: 'parent chat', createdAt: 'x' }],
    memoryItems: [{ kind: 'k', content: 'c', scope: 's' }],
  }),
};

async function build(sub: boolean, model: object = {}, pin: object = {}) {
  const query = vi.fn((sql: string) => {
    const rows =
      sub && sql.includes('runtime.sub_agent')
        ? [{ depth: 1, tools_ceiling: [], skills: [], ...model }]
        : [];
    return Promise.resolve({ rows, rowCount: rows.length });
  });
  const client = { query, release: vi.fn() };
  const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  const agents = {
    getAgent: vi.fn().mockResolvedValue({ instructions: 'i', modelClass: 'triage', ...pin }),
  };
  const acts = createRuntimeActivities({ pool, memory, agents });
  return acts.buildContext({ userId: USER, agentId: AGENT, threadId: TASK, taskId: TASK });
}

describe('buildContext for sub-agent tasks', () => {
  it('starts fresh: no parent transcript, no memory, and records depth', async () => {
    const out = await build(true);
    expect(out.context.turns).toEqual([]);
    expect(out.context.memoryItems).toEqual([]);
    expect(out.context.subAgent).toMatchObject({ depth: 1 });
  });

  it('leaves other turns unchanged', async () => {
    const out = await build(false);
    expect(out.context.turns).toHaveLength(1);
    expect(out.context.memoryItems).toHaveLength(1);
    expect(out.context.subAgent).toBeUndefined();
  });
});

describe('buildContext model for sub-agent tasks', () => {
  const PIN = { modelProvider: 'anthropic', modelId: 'pinned' };
  const STORED = { model_provider: 'openai', model_id: 'routed' };

  it('runs a sub-agent on its stored model, over the agent pin', async () => {
    expect((await build(true, STORED, PIN)).model).toEqual({ provider: 'openai', id: 'routed' });
  });

  it('falls back to the agent pin when a column is null', async () => {
    const half = { model_provider: 'openai', model_id: null };
    expect((await build(true, half, PIN)).model).toEqual({ provider: 'anthropic', id: 'pinned' });
  });

  it('leaves an ordinary task on the agent pin', async () => {
    expect((await build(false, STORED, PIN)).model).toEqual({
      provider: 'anthropic',
      id: 'pinned',
    });
  });
});

describe('buildContext spawn offer', () => {
  /** The room task that delegated TASK, and its room. */
  const ROOM_PARENT = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
  const ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';

  /** The offered tool names of TASK's turn, with messaging and sub-agents configured. */
  async function offered(parentTask: string | null, roomTasks: string[] = []) {
    const query = vi.fn((sql: string, params: unknown[] = []) => {
      let rows: unknown[] = [];
      if (sql.includes('parent_task_id::text AS parent')) rows = [{ parent: parentTask }];
      else if (sql.includes("e.type = 'task.created'")) {
        rows = roomTasks.includes(String(params[0])) ? [{ room_id: ROOM }] : [];
      }
      return Promise.resolve({ rows, rowCount: rows.length });
    });
    const client = { query, release: vi.fn() };
    const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
    const agents = {
      getAgent: vi.fn().mockResolvedValue({ instructions: 'i', modelClass: 'triage' }),
      listAgents: vi.fn().mockResolvedValue({ agents: [] }),
      resolveHandle: vi.fn(),
    };
    const acts = createRuntimeActivities({
      ...{ pool, memory, agents, guard: { proposeAction: vi.fn() } },
      subAgentLimits: { maxConcurrent: 20, maxDepth: 2, maxTotal: 50 },
    });
    const out = await acts.buildContext({
      ...{ userId: USER, agentId: AGENT, threadId: TASK, taskId: TASK },
    });
    return out.tools.map((t) => t.modelName);
  }

  it('offers spawn_subagent to an ordinary solo task', async () => {
    expect(await offered(null)).toContain(SPAWN_SUBAGENT_TOOL_NAME);
  });

  it('offers it to a task delegated by a task outside rooms', async () => {
    expect(await offered(ROOM_PARENT)).toContain(SPAWN_SUBAGENT_TOOL_NAME);
  });

  it('does not offer it to a task delegated out of a room, which still messages', async () => {
    const names = await offered(ROOM_PARENT, [ROOM_PARENT]);
    expect(names).not.toContain(SPAWN_SUBAGENT_TOOL_NAME);
    expect(names).toContain('send_agent_message');
  });
});
