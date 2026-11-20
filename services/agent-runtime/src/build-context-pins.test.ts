import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createRuntimeActivities } from './activities.js';
import type { RuntimeActivityDeps } from './activities.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAY';

const PINS = [
  { title: 'Style guide', text: 'Write short.', tainted: false },
  { title: 'Notes', text: 'From a web page.', tainted: true },
];

const SUB_ROW = { depth: 1, tools_ceiling: [], skills: [] };

/** A pool whose reads find a sub-agent row for the task only when `sub` is set. */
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

describe('buildContext pinned documents', () => {
  it("puts the agent's pins in its own context, with only title, text and tainted", async () => {
    const withTypeName = PINS.map((p) => ({ ...p, $typeName: 'platform.v1.PinnedDoc' }));
    const out = await build(depsWith(false, { pinned: withTypeName }));
    expect(out.context.pinned).toEqual(PINS);
  });

  it("never puts the pins in a sub-agent's context", async () => {
    const out = await build(depsWith(true, { pinned: PINS }));
    expect(out.context).not.toHaveProperty('pinned');
  });

  it.each([[{ pinned: [] }], [{}]])(
    'has no pinned key when there are none (%j)',
    async (answer) => {
      const out = await build(depsWith(false, answer));
      expect(out.context).not.toHaveProperty('pinned');
    },
  );
});
