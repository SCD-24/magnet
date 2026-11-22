import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import type { PrepareSubAgentInput, SpawnToolInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { prepareSubAgent } from './sub-agent.js';
import { planTaskRefusal } from './sub-agent-plan-task.js';
import type { Parent, ParentSubAgent } from './sub-agent-types.js';

vi.mock('@magnet/db', () => ({
  withUserContext: (pool: { client: unknown }, _u: string, fn: (c: unknown) => unknown) =>
    fn(pool.client),
  skillsForAgent: () => Promise.resolve([]),
}));
vi.mock('./room-routing.js', () => ({ loadRoom: () => Promise.resolve(undefined) }));
vi.mock('./agent-wake.js', () => ({
  createDelegatedTask: (_c: unknown, _d: unknown, d: { row: { id: string } }) =>
    Promise.resolve(`child-${d.row.id}`),
}));
vi.mock('./routing-version.js', async (original) => ({
  ...(await original<object>()),
  pinnableVersionOf: () => Promise.resolve(3),
}));

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const REQUEST = '01ARZ3NDEKTSV4RRFFQ69G5FB4';
const PLAN = '01HZY3N8V6Q2W4E5R7T9Y0ABCD';
const OTHER_PLAN = '01HZY3N8V6Q2W4E5R7T9Y0ABCE';
const NOT_OWN = 'plan_task: a sub-agent can only pass on its own plan task';
const NO_TASK = 'plan_task: no such task in an open plan of this agent';
const ALLOW = { outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome;

const INPUT: PrepareSubAgentInput = {
  ...{ userId: USER, taskId: TASK, parentAgentId: AGENT, definitionVersion: '3' },
  ...{ requestId: REQUEST, input: {} },
};
const CALL: SpawnToolInput = { name: 'scout', brief: 'build it', tools: [], skills: [] };
const TASK_PARENT = { hop: 0, correlationId: null, threadId: undefined, delegationDepth: 0 };
const LEAD: Parent = { task: { ...TASK_PARENT, parentInRoom: false }, sub: undefined };
const SUB: ParentSubAgent = { id: 's', rootTaskId: 'r', depth: 1, ceiling: [], skills: [] };

/** A client whose plan read answers with `found` rows. */
const client = (found: number) => {
  const query = vi.fn(() => Promise.resolve({ rows: Array.from({ length: found }, () => ({})) }));
  return { c: { query } as unknown as pg.PoolClient, query };
};

const named = (plan: string, task: string): SpawnToolInput => ({
  ...CALL,
  plan_task: { plan, task },
});

describe('planTaskRefusal', () => {
  it('reads nothing and refuses nothing for a call without plan_task', async () => {
    const { c, query } = client(0);
    expect(await planTaskRefusal(c, INPUT, CALL, LEAD)).toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });

  it('passes an open plan task of the spawning agent, asking for exactly that row', async () => {
    const { c, query } = client(1);
    expect(await planTaskRefusal(c, INPUT, named(PLAN, 'n1-build'), LEAD)).toBeUndefined();
    expect(query).toHaveBeenCalledWith(expect.any(String), [PLAN, 'n1-build', AGENT]);
    const sql = String((query.mock.calls[0] as unknown[])[0]);
    expect(sql).toContain('p.agent_id = $3');
    expect(sql).toContain("p.status = 'open'");
    expect(sql).toContain("t.status IN ('open', 'started')");
  });

  it('refuses when no such row comes back (another agent, a shipped plan, a done task)', async () => {
    const { c } = client(0);
    expect(await planTaskRefusal(c, INPUT, named(PLAN, 'n1-build'), LEAD)).toBe(NO_TASK);
  });

  it('lets a sub-agent parent pass on its own pair and refuses any other unread', async () => {
    const own = { ...LEAD, sub: { ...SUB, planId: PLAN, planTaskId: 'n1-build' } };
    const ok = client(1);
    expect(await planTaskRefusal(ok.c, INPUT, named(PLAN, 'n1-build'), own)).toBeUndefined();
    for (const [parent, call] of [
      [own, named(PLAN, 'n2-test')],
      [own, named(OTHER_PLAN, 'n1-build')],
      [{ ...LEAD, sub: SUB }, named(PLAN, 'n1-build')],
    ] as const) {
      const refused = client(1);
      expect(await planTaskRefusal(refused.c, INPUT, call, parent)).toBe(NOT_OWN);
      expect(refused.query).not.toHaveBeenCalled();
    }
  });
});

describe('prepareSubAgent plan task columns', () => {
  const run = async (planTask?: { plan: string; task: string }) => {
    const inserts: unknown[][] = [];
    const query = vi.fn((text: string, params: unknown[] = []) => {
      let rows: unknown[] = [];
      if (text.includes('t.delegation_depth')) {
        rows = [{ hop: 0, correlation_id: null, delegation_depth: 0, thread_id: null }];
      } else if (text.includes('FROM runtime.plan p')) rows = [{}];
      else if (text.includes('count(*)')) rows = [{ n: 0 }];
      else if (text.includes('INSERT INTO runtime.sub_agent')) inserts.push(params);
      return Promise.resolve({ rows, rowCount: rows.length });
    });
    const prepare = prepareSubAgent({
      pool: { client: { query } } as unknown as pg.Pool,
      agents: { getAgent: () => Promise.resolve({ tools: [] }) },
      guard: { proposeAction: () => Promise.resolve(ALLOW) },
      newId: () => 'sub-1',
      limits: { maxConcurrent: 20, maxDepth: 3, maxTotal: 50 },
    });
    const input = { ...CALL, ...(planTask === undefined ? {} : { plan_task: planTask }) };
    expect(await prepare({ ...INPUT, input })).toMatchObject({ status: 'started' });
    return inserts[0] ?? [];
  };

  // $22 and $23 of the insert (indexes 21 and 22): the plan id and the task id.
  const planColumns = (params: unknown[]) => params.slice(21, 23);

  it('carry the plan id and task id when the spawn names them, else two nulls', async () => {
    expect(planColumns(await run({ plan: PLAN, task: 'n1-build' }))).toEqual([PLAN, 'n1-build']);
    expect(planColumns(await run())).toEqual([null, null]);
  });
});
