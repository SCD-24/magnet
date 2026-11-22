import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import type { PrepareSubAgentInput, SpawnToolInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { prepareSubAgent } from './sub-agent.js';
import { subAgentTurnOf } from './sub-agent-context.js';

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
const ALLOW = { outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome;

const INPUT: PrepareSubAgentInput = {
  ...{ userId: USER, taskId: TASK, parentAgentId: AGENT, definitionVersion: '3' },
  ...{ requestId: REQUEST, input: {} },
};
const CALL: SpawnToolInput = { name: 'scout', brief: 'build it', tools: [], skills: [] };
/** Index of preload_skills ($24) in the sub-agent insert parameters. */
const PRELOAD_PARAM = 23;

describe('prepareSubAgent preload_skills column', () => {
  /** The parameters of the sub-agent insert for a spawn with `extra`. */
  const insertParams = async (extra: Partial<SpawnToolInput>) => {
    const inserts: unknown[][] = [];
    const query = vi.fn((text: string, params: unknown[] = []) => {
      let rows: unknown[] = [];
      if (text.includes('t.delegation_depth')) {
        rows = [{ hop: 0, correlation_id: null, delegation_depth: 0, thread_id: null }];
      } else if (text.includes('count(*)')) rows = [{ n: 0 }];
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
    expect(await prepare({ ...INPUT, input: { ...CALL, ...extra } })).toMatchObject({
      status: 'started',
    });
    return inserts[0] ?? [];
  };

  it('is true in its parameter ($24) only for a spawn with preload_skills true', async () => {
    expect((await insertParams({ preload_skills: true }))[PRELOAD_PARAM]).toBe(true);
    expect((await insertParams({ preload_skills: false }))[PRELOAD_PARAM]).toBe(false);
    expect((await insertParams({}))[PRELOAD_PARAM]).toBe(false);
  });
});

describe('subAgentTurnOf preloadSkills', () => {
  const ROW = { depth: 1, tools_ceiling: [], skills: ['a'], model_provider: null, model_id: null };
  const turnOf = (row: Record<string, unknown>) => {
    const c = { query: () => Promise.resolve({ rows: [row] }) } as unknown as pg.PoolClient;
    return subAgentTurnOf(c, TASK);
  };

  it('is true for a row with preload_skills true', async () => {
    expect((await turnOf({ ...ROW, preload_skills: true }))?.preloadSkills).toBe(true);
  });

  it('is absent for a row with preload_skills false or without the column', async () => {
    expect(await turnOf({ ...ROW, preload_skills: false })).not.toHaveProperty('preloadSkills');
    expect(await turnOf(ROW)).not.toHaveProperty('preloadSkills');
  });
});
