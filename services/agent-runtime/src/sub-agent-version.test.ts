import { Code, ConnectError } from '@connectrpc/connect';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import type { PrepareSubAgentInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { prepareSubAgent } from './sub-agent.js';

const mocks = vi.hoisted(() => ({ created: vi.fn() }));

vi.mock('@magnet/db', async (original) => ({
  ...(await original<object>()),
  skillsForAgent: () => Promise.resolve([]),
}));
vi.mock('./agent-wake.js', () => ({ createDelegatedTask: mocks.created }));
vi.mock('./room-routing.js', async (original) => ({
  ...(await original<object>()),
  loadRoom: () => Promise.resolve(undefined),
}));

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FB3';
const REQUEST = '01ARZ3NDEKTSV4RRFFQ69G5FB4';
const ALLOW = { outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome;
const TOOLS = [{ toolId: 'web', version: 1, actions: ['read'] }];

const request: PrepareSubAgentInput = {
  ...{ userId: USER, taskId: TASK, parentAgentId: AGENT, definitionVersion: '3' },
  ...{ requestId: REQUEST, threadId: THREAD },
  input: {
    name: 'scout',
    brief: 'find it',
    tools: [{ tool_id: 'web', actions: ['read'] }],
    skills: [],
  },
};

/** A spawn that passes every check and the Guard; the registry answers `parent`. */
function setup(parent: () => Promise<{ definitionVersion?: string }>) {
  mocks.created.mockReset();
  mocks.created.mockResolvedValue('child-1');
  const inserts: unknown[][] = [];
  const query = vi.fn((sql: string, params: unknown[] = []) => {
    if (sql.includes('INSERT INTO runtime.sub_agent')) inserts.push(params);
    let rows: unknown[] = [];
    if (sql.includes('t.delegation_depth')) {
      rows = [{ hop: 0, correlation_id: null, delegation_depth: 0, thread_id: THREAD }];
    } else if (sql.includes('SELECT inherited_taint')) rows = [{ inherited_taint: [] }];
    else if (sql.includes('count(*)')) rows = [{ n: 0 }];
    return Promise.resolve({ rows, rowCount: rows.length });
  });
  const pool = {
    connect: () => Promise.resolve({ query, release: vi.fn() }),
  } as unknown as pg.Pool;
  const guard = { proposeAction: vi.fn(() => Promise.resolve(ALLOW)) };
  const getAgent = () => parent().then((a) => ({ tools: TOOLS, ...a }));
  const prepare = prepareSubAgent({ pool, agents: { getAgent }, guard, newId: () => 'sub-1' });
  return { prepare, inserts };
}

describe('prepareSubAgent pins the parent active version on the child task (#678)', () => {
  it('passes the parent version to the child task', async () => {
    const s = setup(() => Promise.resolve({ definitionVersion: '7' }));
    expect(await s.prepare(request)).toMatchObject({ status: 'started' });
    expect(mocks.created.mock.calls[0]?.[2]).toMatchObject({ definitionVersion: 7 });
  });

  it.each([
    ['no version', () => Promise.resolve({})],
    ['an unparsable version', () => Promise.resolve({ definitionVersion: 'x' })],
  ])('rejects, creating no child task or row, when the parent has %s', async (_why, parent) => {
    const s = setup(parent);
    expect(await s.prepare(request)).toEqual({
      status: 'rejected',
      error: 'parent agent has no active version; sub-agent not started',
    });
    expect(mocks.created).not.toHaveBeenCalled();
    expect(s.inserts).toEqual([]);
  });

  it('rejects, creating nothing, when the parent agent is gone at the pin (NotFound)', async () => {
    // The spawn checks read the parent first; it vanishes before the version is pinned.
    let reads = 0;
    const s = setup(() =>
      ++reads === 1
        ? Promise.resolve({ definitionVersion: '7' })
        : Promise.reject(new ConnectError('gone', Code.NotFound)),
    );
    expect(await s.prepare(request)).toMatchObject({ status: 'rejected' });
    expect(mocks.created).not.toHaveBeenCalled();
    expect(s.inserts).toEqual([]);
  });
});
