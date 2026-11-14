import type { IncomingMessage, ServerResponse } from 'node:http';
import { SubAgentsResponse } from '@magnet/api-contract';
import { describe, expect, it, vi } from 'vitest';
import { SUB_AGENTS_LIST_MAX, dispatchSubAgents, isSubAgentsRoute } from './sub-agents.js';

const TASK = '01HZZZZZZZZZZZZZZZZZZZZZZZ';
const SUB = '01HZZZZZZZZZZZZZZZZZZZZZZA';

function setup(taskRows: unknown[], subRows: unknown[]) {
  const query = vi.fn(async (sql: string) => {
    if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql) || /set_config|SET /i.test(sql)) return { rows: [] };
    if (sql.includes('FROM runtime.task')) return { rows: taskRows };
    return { rows: subRows };
  });
  const pool = { connect: async () => ({ query, release: () => undefined }) };
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  return { pool, res, query };
}

const row = {
  id: SUB,
  name: 'researcher',
  status: 'completed',
  depth: 1,
  parent_sub_agent_id: null,
  tools_ceiling: [{ tool_id: 'web', actions: ['search'] }],
  skills: ['pdf'],
  isolation: 'none',
  workspace_path: null,
  workspace_changed: null,
  model_provider: 'anthropic',
  model_id: 'haiku',
  model_tier: 'fast',
  model_source: 'decision',
  created_at: new Date('2026-01-01T00:00:00Z'),
  ended_at: new Date('2026-01-01T00:01:00Z'),
};

describe('sub-agents route', () => {
  it('matches only GET on the task path', () => {
    expect(isSubAgentsRoute('GET', `/v1/tasks/${TASK}/sub-agents`)).toBe(true);
    expect(isSubAgentsRoute('POST', `/v1/tasks/${TASK}/sub-agents`)).toBe(false);
  });

  it('lists sub-agents including ended ones in the contract shape', async () => {
    const { pool, res } = setup(
      [{ '?column?': 1 }],
      [row, { ...row, status: 'running', ended_at: null }],
    );
    await dispatchSubAgents(
      { pool: pool as never },
      '01HZZZZZZZZZZZZZZZZZZZZZZT',
      { method: 'GET' } as IncomingMessage,
      `/v1/tasks/${TASK}/sub-agents`,
      res as unknown as ServerResponse,
    );
    expect(res.writeHead.mock.calls[0]?.[0]).toBe(200);
    const body = JSON.parse(String(res.end.mock.calls[0]?.[0]));
    expect(SubAgentsResponse.parse(body).sub_agents).toHaveLength(2);
    expect(body.sub_agents[0].skills).toEqual([{ key: 'pdf', name: 'pdf' }]);
    expect(body.sub_agents[0]).toMatchObject({
      model_provider: 'anthropic',
      model_id: 'haiku',
      model_tier: 'fast',
      model_source: 'decision',
    });
  });

  it('reports null model fields for a row written before model choice', async () => {
    const legacy = {
      ...row,
      model_provider: null,
      model_id: null,
      model_tier: null,
      model_source: null,
    };
    const { pool, res, query } = setup([{ '?column?': 1 }], [legacy]);
    await dispatchSubAgents(
      { pool: pool as never },
      '01HZZZZZZZZZZZZZZZZZZZZZZT',
      { method: 'GET' } as IncomingMessage,
      `/v1/tasks/${TASK}/sub-agents`,
      res as unknown as ServerResponse,
    );
    const body = SubAgentsResponse.parse(JSON.parse(String(res.end.mock.calls[0]?.[0])));
    expect(body.sub_agents[0]).toMatchObject({ model_provider: null, model_tier: null });
    const list = (query.mock.calls as unknown as [string][]).find(([q]) => q.includes('sub_agent'));
    expect(list?.[0]).toContain('model_tier');
  });

  it('lists at most the maximum, oldest first, and says when it left some out', async () => {
    const many = Array.from({ length: SUB_AGENTS_LIST_MAX + 1 }, () => row);
    const { pool, res, query } = setup([{ '?column?': 1 }], many);
    await dispatchSubAgents(
      { pool: pool as never },
      '01HZZZZZZZZZZZZZZZZZZZZZZT',
      { method: 'GET' } as IncomingMessage,
      `/v1/tasks/${TASK}/sub-agents`,
      res as unknown as ServerResponse,
    );
    const body = SubAgentsResponse.parse(JSON.parse(String(res.end.mock.calls[0]?.[0])));
    expect(body.sub_agents).toHaveLength(SUB_AGENTS_LIST_MAX);
    expect(body.truncated).toBe(true);
    const calls = query.mock.calls as unknown as [string, unknown[]][];
    const list = calls.find(([sql]) => sql.includes('FROM runtime.sub_agent'));
    expect(list?.[0]).toContain('ORDER BY created_at, id LIMIT $2');
    expect(list?.[1]).toEqual([TASK, SUB_AGENTS_LIST_MAX + 1]);
    // The brief and the raw answer stay out of the API.
    expect(list?.[0]).not.toContain('brief');
  });

  it('does not report truncation for a list that fits', async () => {
    const { pool, res } = setup([{ '?column?': 1 }], Array(SUB_AGENTS_LIST_MAX).fill(row));
    await dispatchSubAgents(
      { pool: pool as never },
      '01HZZZZZZZZZZZZZZZZZZZZZZT',
      { method: 'GET' } as IncomingMessage,
      `/v1/tasks/${TASK}/sub-agents`,
      res as unknown as ServerResponse,
    );
    const body = JSON.parse(String(res.end.mock.calls[0]?.[0]));
    expect(body.sub_agents).toHaveLength(SUB_AGENTS_LIST_MAX);
    expect(body).not.toHaveProperty('truncated');
  });

  it('answers 404 for a task the caller cannot see', async () => {
    const { pool, res } = setup([], []);
    await dispatchSubAgents(
      { pool: pool as never },
      '01HZZZZZZZZZZZZZZZZZZZZZZT',
      { method: 'GET' } as IncomingMessage,
      `/v1/tasks/${TASK}/sub-agents`,
      res as unknown as ServerResponse,
    );
    expect(res.writeHead.mock.calls[0]?.[0]).toBe(404);
  });
});
