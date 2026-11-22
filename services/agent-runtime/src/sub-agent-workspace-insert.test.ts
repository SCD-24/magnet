import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import type { PrepareSubAgentInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareSubAgent } from './sub-agent.js';

const mocks = vi.hoisted(() => ({ created: vi.fn() }));

vi.mock('@magnet/db', () => ({
  withUserContext: (pool: { client: unknown }, _u: string, fn: (c: unknown) => unknown) =>
    fn(pool.client),
  skillsForAgent: () => Promise.resolve([]),
}));
vi.mock('./room-routing.js', () => ({ loadRoom: () => Promise.resolve(undefined) }));
vi.mock('./agent-wake.js', () => ({ createDelegatedTask: mocks.created }));
vi.mock('./routing-version.js', async (original) => ({
  ...(await original<object>()),
  pinnableVersionOf: () => Promise.resolve(3),
}));

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FB3';
const REPO = '~/code/app';
const ALLOW = { outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome;
const TOOLS = [{ toolId: 'web', version: 1, actions: ['read'] }];
const BUSY =
  'repo: another sub-agent already works in this repository without a folder of its own; give this one isolation "workspace" or wait for it';

interface Row {
  status: string;
  repo: unknown;
  isolation: unknown;
}

function setup() {
  const rows: Row[] = [];
  const inserts: [string, unknown[]][] = [];
  let n = 0;
  mocks.created.mockImplementation(() => Promise.resolve(`child-${String(++n)}`));
  const query = vi.fn((text: string, params: unknown[] = []) => {
    let r: unknown[] = [];
    if (text.includes('t.delegation_depth')) {
      r = [{ hop: 0, correlation_id: null, delegation_depth: 0, thread_id: THREAD }];
    } else if (text.includes('workspace_repo = $2')) {
      r = rows.filter((x) => x.status === 'running' && x.repo === params[1]);
      r = r.filter((x) => (x as Row).isolation === 'none');
    } else if (text.includes('count(*)')) {
      r = [{ n: 0 }];
    } else if (text.includes('INSERT INTO runtime.sub_agent')) {
      inserts.push([text, params]);
      rows.push({ status: 'running', repo: params[25], isolation: params[12] });
    }
    return Promise.resolve({ rows: r, rowCount: r.length });
  });
  let ids = 0;
  const prepare = prepareSubAgent({
    pool: { client: { query } } as unknown as pg.Pool,
    agents: { getAgent: () => Promise.resolve({ tools: TOOLS }) },
    guard: { proposeAction: () => Promise.resolve(ALLOW) },
    newId: () => `sub-${String(++ids)}`,
    limits: { maxConcurrent: 20, maxDepth: 2, maxTotal: 50 },
    workspaces: { prepare: vi.fn(), finish: vi.fn() },
  });
  return { prepare, rows, inserts };
}

const call = (extra: object) => ({
  ...{ name: 'n', brief: 'b', tools: [{ tool_id: 'web', actions: ['read'] }], skills: [] },
  ...extra,
});
const request = (requestId: string, input: unknown): PrepareSubAgentInput => ({
  ...{ userId: USER, taskId: TASK, parentAgentId: AGENT, definitionVersion: '3', requestId },
  ...{ input, threadId: THREAD },
});

beforeEach(() => {
  mocks.created.mockReset();
});

describe('spawn repo and isolation on the sub-agent row', () => {
  it('gives a spawn with repo alone a folder of its own, pending', async () => {
    const s = setup();
    const res = await s.prepare(request('r1', call({ repo: REPO })));
    expect(res).toMatchObject({ status: 'started', workspace: 'pending' });
    const params = s.inserts[0]?.[1] ?? [];
    expect(params[12]).toBe('workspace');
    expect(params[13]).toBeNull();
    expect(params.slice(25)).toEqual([REPO, 'pending']);
  });

  it('appends workspace_repo and workspace_state as the last two parameters, $26 and $27', async () => {
    const s = setup();
    await s.prepare(request('r1', call({})));
    const [text, params] = s.inserts[0] ?? ['', []];
    expect(text).toContain('review_id, workspace_repo, workspace_state, status)');
    expect(text).toContain("$25, $26, $27, 'running')");
    expect(params).toHaveLength(27);
    expect(params.slice(25)).toEqual([null, null]);
  });

  it('stores repo with isolation none without a state, and refuses a second one while it runs', async () => {
    const s = setup();
    const shared = call({ repo: REPO, isolation: 'none' });
    const first = await s.prepare(request('r1', shared));
    expect(first).toMatchObject({ status: 'started' });
    expect(first).not.toHaveProperty('workspace');
    expect(s.inserts[0]?.[1][12]).toBe('none');
    expect(s.inserts[0]?.[1].slice(25)).toEqual([REPO, null]);
    expect(await s.prepare(request('r2', shared))).toEqual({ status: 'rejected', error: BUSY });
    expect(
      await s.prepare(request('r3', call({ repo: '~/code/other', isolation: 'none' }))),
    ).toMatchObject({ status: 'started' });
    expect(await s.prepare(request('r4', call({ repo: REPO })))).toMatchObject({
      status: 'started',
      workspace: 'pending',
    });
    for (const row of s.rows) row.status = 'completed';
    expect(await s.prepare(request('r5', shared))).toMatchObject({ status: 'started' });
  });
});
