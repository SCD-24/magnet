import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { createRuntimeActivities } from './activities.js';
import type { DescribedTool, RuntimeActivityDeps, ToolRef } from './activities.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAY';

const SUB_AGENT_SQL = 'FROM runtime.sub_agent WHERE';
const SUB_ROW = { depth: 1, tools_ceiling: [], skills: [], model_provider: null, model_id: null };
const MEMORY_REF: ToolRef = { toolId: 'memory', version: 1, actions: ['search'] };
const ITEM = { kind: 'fact', content: 'likes tea', scope: 'agent' };

/** A pool answering every read with no rows, except the sub-agent row when `subAgent` is set. */
function pool(subAgent: boolean): pg.Pool {
  const query = (sql: string) => {
    const rows = subAgent && sql.includes(SUB_AGENT_SQL) ? [SUB_ROW] : [];
    return Promise.resolve({ rows, rowCount: rows.length });
  };
  const client = { query, release: () => undefined };
  return { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
}

const described = (refs: ToolRef[]): DescribedTool[] =>
  refs.flatMap((r) =>
    r.actions.map((action) => ({
      ...{ modelName: `${r.toolId}_${action}`, toolId: r.toolId, version: r.version, action },
      ...{ toolRef: `${r.toolId}@${String(r.version)}`, description: 'd', inputSchemaJson: '{}' },
      ...{ destination: '', credentialHandle: '' },
    })),
  );

/** One buildContext over an agent holding the memory tool; `answer` is memory-engine's reply. */
async function build(input: { query?: string; taskId?: string }, answer: object, sub = false) {
  const mem = {
    buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [ITEM], ...answer }),
  };
  const deps: RuntimeActivityDeps = {
    pool: pool(sub),
    memory: mem,
    agents: {
      getAgent: vi
        .fn()
        .mockResolvedValue({ instructions: 'i', modelClass: 'm', tools: [MEMORY_REF] }),
      listAgents: vi.fn().mockResolvedValue({ agents: [] }),
      resolveHandle: vi.fn(),
    },
    tools: {
      describeTools: vi.fn((r: { refs: ToolRef[] }) =>
        Promise.resolve({ tools: described(r.refs) }),
      ),
    },
  };
  const acts = createRuntimeActivities(deps);
  const out = await acts.buildContext({ userId: USER, agentId: AGENT, threadId: THREAD, ...input });
  return { out, request: mem.buildContext.mock.calls[0]?.[0] as Record<string, unknown> };
}

describe('buildContext memory retrieval', () => {
  it('sends the task text and task id to memory-engine', async () => {
    const { request } = await build({ query: 'plan the trip', taskId: TASK }, {});
    expect(request).toMatchObject({ query: 'plan the trip', taskId: TASK });
  });

  it('cuts the task text to 2,000 characters', async () => {
    const { request } = await build({ query: 'x'.repeat(2500), taskId: TASK }, {});
    expect(request['query']).toBe('x'.repeat(2000));
  });

  it('sends no query key for a request without text or with blank text', async () => {
    for (const input of [{}, { query: '  \n' }]) {
      const { request } = await build({ ...input, taskId: TASK }, {});
      expect(request).not.toHaveProperty('query');
    }
    expect((await build({}, {})).request).not.toHaveProperty('taskId');
  });

  it('still gives a sub-agent no memory items, though its query is sent', async () => {
    const { out, request } = await build({ query: 'q', taskId: TASK }, {}, true);
    expect(request).toMatchObject({ query: 'q', taskId: TASK });
    expect(out.context.memoryItems).toEqual([]);
  });

  it('offers the memory tool only when memory-engine answers that retrieval is enabled', async () => {
    const offered = async (answer: object) =>
      (await build({ query: 'q', taskId: TASK }, answer)).out.tools.map((t) => t.modelName);
    expect(await offered({ retrievalEnabled: true })).toContain('memory_search');
    expect(await offered({ retrievalEnabled: false })).not.toContain('memory_search');
    expect(await offered({})).not.toContain('memory_search');
  });
});
