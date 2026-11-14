import type { PrepareSubAgentInput, PrepareSubAgentResult } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { insertSubAgent } from './sub-agent-insert.js';
import type { InsertCtx } from './sub-agent-insert.js';
import type { ParentSubAgent, SubAgentDeps, SubAgentLimits } from './sub-agent-types.js';

const mocks = vi.hoisted(() => ({ created: vi.fn() }));

vi.mock('./agent-wake.js', () => ({ createDelegatedTask: mocks.created }));

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const ROOT = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
const PARENT_SUB = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const REQUEST = '01ARZ3NDEKTSV4RRFFQ69G5FB4';
const OTHER_REQUEST = '01ARZ3NDEKTSV4RRFFQ69G5FB5';
const CHILD_TASK = '01ARZ3NDEKTSV4RRFFQ69G5FB6';
const SUB_AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FB7';
const TOTAL_REACHED =
  'this task has reached its total number of sub-agents and cannot spawn more; do not retry, finish the remaining work yourself';
const LIMITS: SubAgentLimits = { maxConcurrent: 20, maxDepth: 2, maxTotal: 50 };
const ENDED = ['completed', 'failed', 'timed_out', 'cancelled'];

/** A stored sub-agent row, with the request that created its child task. */
interface Row {
  id: string;
  rootTaskId: string;
  childTaskId: string;
  requestId: string;
  status: string;
}

/** `n` sub-agents under `rootTaskId`, each with `status` (or cycling through the ended ones). */
const seeded = (n: number, rootTaskId: string, status?: string): Row[] =>
  Array.from({ length: n }, (_, i) => ({
    ...{ id: `seed-${String(i)}`, rootTaskId, childTaskId: `seed-task-${String(i)}` },
    ...{ requestId: `seed-request-${String(i)}`, status: status ?? ENDED[i % ENDED.length] ?? '' },
  }));

function setup(rows: Row[], limits: SubAgentLimits | undefined = LIMITS) {
  const queries: [string, unknown[]][] = [];
  const query = vi.fn((text: string, params: unknown[] = []) => {
    queries.push([text, params]);
    let r: unknown[] = [];
    if (text.includes('JOIN runtime.task')) {
      r = rows
        .filter((x) => x.requestId === params[0])
        .map((x) => ({ id: x.id, child_task_id: x.childTaskId, name: 'n', brief: 'b' }));
    } else if (text.includes('count(*)')) {
      const under = rows.filter((x) => x.rootTaskId === params[0]);
      const counted = text.includes("'running'")
        ? under.filter((x) => x.status === 'running')
        : under;
      r = [{ n: counted.length }];
    } else if (text.includes('INSERT INTO runtime.sub_agent')) {
      const [id, rootTaskId, childTaskId] = [params[0], params[4], params[5]] as string[];
      rows.push({ ...{ id: id ?? '', rootTaskId: rootTaskId ?? '' }, ...INSERTED(childTaskId) });
    }
    return Promise.resolve({ rows: r, rowCount: r.length });
  });
  const deps = {
    newId: () => SUB_AGENT,
    ...(limits === undefined ? {} : { limits }),
  } as unknown as SubAgentDeps;
  const insert = (ctx: InsertCtx): Promise<PrepareSubAgentResult> =>
    insertSubAgent({ query } as unknown as pg.PoolClient, deps, ctx);
  return { insert, rows, queries };
}

const INSERTED = (childTaskId: string | undefined) => ({
  ...{ childTaskId: childTaskId ?? '', requestId: REQUEST, status: 'running' },
});

const input = (requestId: string, taskId: string): PrepareSubAgentInput => ({
  ...{ userId: USER, taskId, parentAgentId: AGENT, definitionVersion: '3', requestId },
  input: {},
});

/** The insert context of a spawn by `taskId`; `sub` is its own row when it is a sub-agent's task. */
const ctxOf = (requestId: string, taskId = ROOT, sub?: ParentSubAgent): InsertCtx => ({
  input: input(requestId, taskId),
  call: { name: 'n', brief: 'b', tools: [{ tool_id: 'web', actions: ['read'] }], skills: [] },
  parent: {
    task: {
      hop: 0,
      correlationId: null,
      threadId: undefined,
      delegationDepth: 0,
      parentInRoom: false,
    },
    sub,
  },
  version: 3,
  model: {
    ...{ tier: null, provider: null, model: null, source: 'parent', complexityHint: null },
    ...{ decisionMs: null, confidence: null },
  },
});

const inserts = (queries: [string, unknown[]][]): number =>
  queries.filter((q) => q[0].includes('INSERT INTO runtime.sub_agent')).length;

beforeEach(() => {
  mocks.created.mockReset().mockResolvedValue(CHILD_TASK);
});

describe('insertSubAgent total per root task', () => {
  it('starts the last sub-agent under the total, counting ended ones', async () => {
    const s = setup(seeded(49, ROOT));
    expect(await s.insert(ctxOf(REQUEST))).toMatchObject({
      status: 'started',
      subAgentId: SUB_AGENT,
      childTaskId: CHILD_TASK,
    });
    expect(s.rows).toHaveLength(50);
  });

  it('refuses at the total with the fixed text although nothing is running, creating nothing', async () => {
    const s = setup(seeded(50, ROOT));
    expect(await s.insert(ctxOf(REQUEST))).toEqual({ status: 'rejected', error: TOTAL_REACHED });
    expect(TOTAL_REACHED).not.toContain('\n');
    expect(mocks.created).not.toHaveBeenCalled();
    expect(inserts(s.queries)).toBe(0);
    expect(s.rows).toHaveLength(50);
  });

  it('does not count the sub-agents of another root task', async () => {
    const s = setup(seeded(50, TASK));
    expect(await s.insert(ctxOf(REQUEST))).toMatchObject({ status: 'started' });
  });

  it('reports the total when the running limit is reached too, and the running limit below it', async () => {
    const both = setup(seeded(50, ROOT, 'running'));
    expect(await both.insert(ctxOf(REQUEST))).toEqual({ status: 'rejected', error: TOTAL_REACHED });
    const running = setup(seeded(20, ROOT, 'running'));
    expect(await running.insert(ctxOf(REQUEST))).toMatchObject({
      status: 'rejected',
      error: expect.stringContaining('wait for running') as unknown,
    });
  });

  it('returns the sub-agent already created for the request at the total, reading no count', async () => {
    const rows = seeded(50, ROOT);
    const last = rows[49];
    if (last === undefined) throw new Error('no seeded row');
    last.requestId = OTHER_REQUEST;
    const s = setup(rows);
    expect(await s.insert(ctxOf(OTHER_REQUEST))).toMatchObject({
      status: 'started',
      subAgentId: last.id,
      childTaskId: last.childTaskId,
    });
    expect(s.queries.filter((q) => q[0].includes('count(*)'))).toHaveLength(0);
    expect(mocks.created).not.toHaveBeenCalled();
    expect(await s.insert(ctxOf(REQUEST))).toEqual({ status: 'rejected', error: TOTAL_REACHED });
  });

  it('counts a nested spawn against the root task, not the spawning child task', async () => {
    const sub = { id: PARENT_SUB, rootTaskId: ROOT, depth: 1, ceiling: [], skills: [] };
    const s = setup(seeded(50, ROOT));
    expect(await s.insert(ctxOf(REQUEST, TASK, sub))).toEqual({
      status: 'rejected',
      error: TOTAL_REACHED,
    });
    const counts = s.queries.filter((q) => q[0].includes('count(*)'));
    expect(counts.map((q) => q[1])).toEqual([[ROOT]]);
    const under = setup(seeded(49, ROOT));
    expect(await under.insert(ctxOf(REQUEST, TASK, sub))).toMatchObject({ status: 'started' });
    expect(under.rows[49]).toMatchObject({ rootTaskId: ROOT });
  });

  it('applies the default total of 50 when the deps carry no limits', async () => {
    const under = setup(seeded(49, ROOT), undefined);
    expect(await under.insert(ctxOf(REQUEST))).toMatchObject({ status: 'started' });
    const at = setup(seeded(50, ROOT), undefined);
    expect(await at.insert(ctxOf(REQUEST))).toEqual({ status: 'rejected', error: TOTAL_REACHED });
  });
});
