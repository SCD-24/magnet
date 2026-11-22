import type { PrepareSubAgentInput } from '@magnet/runtime-contracts';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { REVIEWER_NAME } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { SPAWN_DISABLED_TEXT } from './sub-agent-checks.js';
import { prepareSubAgent } from './sub-agent.js';
import type { ToolRef } from './tool-describe.js';

vi.mock('@magnet/db', async (original) => ({
  ...(await original<object>()),
  skillsForAgent: () => Promise.resolve([]),
}));
vi.mock('./agent-wake.js', () => ({ createDelegatedTask: () => Promise.resolve('child-1') }));
vi.mock('./routing-version.js', async (original) => ({
  ...(await original<object>()),
  pinnableVersionOf: () => Promise.resolve(3),
}));
vi.mock('./room-routing.js', async (original) => ({
  ...(await original<object>()),
  loadRoom: () => Promise.resolve(undefined),
}));

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FB3';
const REQUEST = '01ARZ3NDEKTSV4RRFFQ69G5FB4';
const SUB_AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FB6';
const PLAN = '01ARZ3NDEKTSV4RRFFQ69G5FB7';
const ALLOW = { outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome;
const REVIEW_INDEX = 24;

const SEARCH_REF: ToolRef = { toolId: 'web_search', version: 1, actions: ['search'] };
const PLAN_REF: ToolRef = { toolId: 'plan', version: 1, actions: ['show', 'record_review'] };
/** The review joined with its plan, as the review read returns it. */
const REVIEW_ROW = {
  ...{ plan_id: PLAN, status: 'requested', commit_sha: 'b'.repeat(40), base_sha: 'a'.repeat(40) },
  ...{ context: 'look', review_tainted: false, agent_id: AGENT, repo_label: 'repo' },
  ...{ repo_key: 'key', goal: 'ship it', plan_tainted: false },
};
const PLAN_TASK = { id: 'n1', title: 'Build', done_when: 'tests pass', tainted: false };
const SEARCH = { tool_id: 'web_search', actions: ['search'] };

const request = (input: unknown): PrepareSubAgentInput => ({
  ...{ userId: USER, taskId: TASK, parentAgentId: AGENT, definitionVersion: '3' },
  ...{ requestId: REQUEST, input, threadId: THREAD },
});

/** A lead task of an agent with sub-agents switched off, with the pool and Guard its spawn reaches. */
function world() {
  const inserts: unknown[][] = [];
  const query = vi.fn((sql: string, params: unknown[] = []) => {
    if (sql.includes('INSERT INTO runtime.sub_agent')) inserts.push(params);
    let rows: unknown[] = [];
    if (sql.includes('t.delegation_depth')) {
      rows = [{ hop: 0, correlation_id: null, delegation_depth: 0, thread_id: THREAD }];
    } else if (sql.includes('FROM runtime.plan_review r')) rows = [REVIEW_ROW];
    else if (sql.includes('FROM runtime.plan_task')) rows = [PLAN_TASK];
    else if (sql.includes('count(*)')) rows = [{ n: 0 }];
    return Promise.resolve({ rows, rowCount: rows.length });
  });
  const pool = {
    connect: () => Promise.resolve({ query, release: vi.fn() }),
  } as unknown as pg.Pool;
  const agents = {
    getAgent: () =>
      Promise.resolve({ modelClass: 'triage', tools: [SEARCH_REF, PLAN_REF], spawnDisabled: true }),
  };
  const guard = { proposeAction: vi.fn(() => Promise.resolve(ALLOW)) };
  const prepare = prepareSubAgent({ pool, agents, guard, newId: () => SUB_AGENT });
  return { prepare, guard, inserts };
}

describe('prepareSubAgent: an agent with sub-agents switched off', () => {
  it('refuses the spawn without asking the Guard or writing a row', async () => {
    const w = world();
    const spawn = { name: 'scout', brief: 'find the report', tools: [SEARCH], skills: [] };
    expect(await w.prepare(request(spawn))).toEqual({
      status: 'rejected',
      error: SPAWN_DISABLED_TEXT,
    });
    expect(w.guard.proposeAction).not.toHaveBeenCalled();
    expect(w.inserts).toEqual([]);
  });

  it('starts its reviewer: asks the Guard and writes the row with the review id', async () => {
    const w = world();
    const res = await w.prepare({ ...request({}), review: { reviewId: REQUEST } });
    expect(res).toMatchObject({ status: 'started', name: REVIEWER_NAME });
    expect(w.guard.proposeAction).toHaveBeenCalledTimes(1);
    expect(w.inserts).toHaveLength(1);
    expect(w.inserts[0]?.[REVIEW_INDEX]).toBe(REQUEST);
  });
});
