import type { PrepareSubAgentInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { SPAWN_DISABLED_TEXT } from './sub-agent-checks.js';
import { prepareSubAgent } from './sub-agent.js';
import type { ToolRef } from './tool-describe.js';

vi.mock('@magnet/db', async (original) => ({
  ...(await original<object>()),
  skillsForAgent: () => Promise.resolve([]),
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

const SEARCH_REF: ToolRef = { toolId: 'web_search', version: 1, actions: ['search'] };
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
    const rows = sql.includes('t.delegation_depth')
      ? [{ hop: 0, correlation_id: null, delegation_depth: 0, thread_id: THREAD }]
      : [];
    return Promise.resolve({ rows, rowCount: rows.length });
  });
  const pool = {
    connect: () => Promise.resolve({ query, release: vi.fn() }),
  } as unknown as pg.Pool;
  const agents = {
    getAgent: () =>
      Promise.resolve({ modelClass: 'triage', tools: [SEARCH_REF], spawnDisabled: true }),
  };
  const guard = { proposeAction: vi.fn() };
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
});
