import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createRuntimeActivities } from './activities.js';
import type { RuntimeActivityDeps } from './activities.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const SURFACE_SQL = 'SELECT e.source';
const SUB_SQL = 'FROM runtime.sub_agent WHERE child_task_id';

/** A pool whose source-event read answers `source`, and finds a sub-agent row only when `sub`. */
function poolFor(source: string | Error | undefined, sub = false): pg.Pool {
  const query = vi.fn((sql: string) => {
    if (sql.includes(SURFACE_SQL)) {
      if (source instanceof Error) return Promise.reject(source);
      return Promise.resolve({ rows: source === undefined ? [] : [{ source }] });
    }
    if (sub && sql.includes(SUB_SQL)) {
      return Promise.resolve({ rows: [{ depth: 1, tools_ceiling: [], skills: [] }] });
    }
    return Promise.resolve({ rows: [] });
  });
  return { connect: () => Promise.resolve({ query, release: vi.fn() }) } as unknown as pg.Pool;
}

const build = (pool: pg.Pool, taskId: string | null = TASK) => {
  const deps: RuntimeActivityDeps = {
    pool,
    memory: { buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [] }) },
    agents: { getAgent: vi.fn().mockResolvedValue({ instructions: 'i', modelClass: 'triage' }) },
  };
  const req = { userId: USER, agentId: AGENT, threadId: THREAD };
  return createRuntimeActivities(deps).buildContext(taskId === null ? req : { ...req, taskId });
};

describe('buildContext reply surface (#540)', () => {
  it('marks an own turn from a web-app message as web, and a channel message as channel', async () => {
    expect((await build(poolFor('web-app'))).context.replySurface).toBe('web');
    expect((await build(poolFor('slack'))).context.replySurface).toBe('channel');
  });

  it('leaves it unset when the task has no user message source, or no task id', async () => {
    expect((await build(poolFor(undefined))).context).not.toHaveProperty('replySurface');
    expect((await build(poolFor('web-app'), null)).context).not.toHaveProperty('replySurface');
  });

  it('never sets it on a sub-agent turn: a sub-agent answers its parent', async () => {
    const out = await build(poolFor('web-app', true));
    expect(out.context).not.toHaveProperty('replySurface');
  });

  it('leaves it unset, and still builds the turn, when the read fails', async () => {
    const out = await build(poolFor(new Error('boom')));
    expect(out.context).not.toHaveProperty('replySurface');
  });
});
