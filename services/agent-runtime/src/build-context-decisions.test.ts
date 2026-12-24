import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createRuntimeActivities } from './activities.js';
import type { RuntimeActivityDeps } from './activities.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAY';

const DECISIONS = [
  { id: '01ARZ3NDEKTSV4RRFFQ69G5FB1', text: 'Use Postgres.', createdAt: '2026-01-01T00:00:00Z' },
  { id: '01ARZ3NDEKTSV4RRFFQ69G5FB2', text: 'From a page.', createdAt: '2026-01-02T00:00:00Z' },
];
const WIRE = [
  { ...DECISIONS[0], taint: [], source: 'agent', $typeName: 'platform.v1.ContextDecision' },
  { ...DECISIONS[1], taint: ['web'], source: 'agent', $typeName: 'platform.v1.ContextDecision' },
];

const SUB_ROW = { depth: 1, tools_ceiling: [], skills: [] };

function poolFor(sub: boolean): pg.Pool {
  const query = vi.fn((sql: string) => {
    const found = sub && sql.includes('FROM runtime.sub_agent WHERE child_task_id');
    return Promise.resolve({ rows: found ? [SUB_ROW] : [] });
  });
  return { connect: () => Promise.resolve({ query, release: vi.fn() }) } as unknown as pg.Pool;
}

function depsWith(sub: boolean, answer: object): RuntimeActivityDeps {
  return {
    pool: poolFor(sub),
    memory: { buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [], ...answer }) },
    agents: {
      getAgent: vi.fn().mockResolvedValue({ instructions: 'i', modelClass: 'triage' }),
    },
  };
}

const build = (deps: RuntimeActivityDeps) =>
  createRuntimeActivities(deps).buildContext({
    ...{ userId: USER, agentId: AGENT, threadId: THREAD, taskId: TASK },
  });

describe('buildContext decision records', () => {
  it("puts the agent's decision records in its own context with their labels", async () => {
    const out = await build(depsWith(false, { decisions: WIRE }));
    expect(out.context.decisions).toEqual([
      { ...DECISIONS[0], taint: [] },
      { ...DECISIONS[1], taint: ['web'] },
    ]);
  });

  it("never puts the decision records in a sub-agent's context", async () => {
    const out = await build(depsWith(true, { decisions: WIRE }));
    expect(out.context).not.toHaveProperty('decisions');
  });

  it.each([[{ decisions: [] }], [{}]])(
    'has no decisions key when there are none (%j)',
    async (answer) => {
      const out = await build(depsWith(false, answer));
      expect(out.context).not.toHaveProperty('decisions');
    },
  );
});
