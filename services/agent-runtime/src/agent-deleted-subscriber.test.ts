import { createLogger } from '@magnet/service-kit';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { handleAgentDeleted } from './agent-deleted-subscriber.js';
import type { RoutingDeps } from './routing.js';
import { TASK_CANCEL_SIGNAL } from './workflows/task-cancel.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAW';

function setup(tasks: { id: string; workflow_id: string }[], withHandle = true) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const client = {
    query: (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      return Promise.resolve({ rows: sql.includes('SELECT id, workflow_id') ? tasks : [] });
    },
    release: () => undefined,
  };
  const cancel = vi.fn<() => Promise<unknown>>(() => Promise.resolve());
  const calls: string[] = [];
  const signal = vi.fn<(name: string, arg: unknown) => Promise<void>>(() => {
    calls.push('signal');
    return Promise.resolve();
  });
  const cancelled = cancel.mockImplementation(() => {
    calls.push('cancel');
    return Promise.resolve();
  });
  const getHandle = vi.fn<(id: string) => { signal: typeof signal; cancel: typeof cancel }>(() => ({
    signal,
    cancel: cancelled,
  }));
  const deps = {
    pool: { connect: () => Promise.resolve(client) } as unknown as pg.Pool,
    logger: createLogger('test', 'silent'),
    temporal: { workflow: { start: vi.fn(), ...(withHandle ? { getHandle } : {}) } },
  } as unknown as RoutingDeps;
  return { deps, queries, cancel, getHandle, signal, calls };
}

const row = (payload: object) => ({ id: 'E', user_id: USER, payload });

describe('agent.deleted subscriber', () => {
  it('cancels each open workflow of the deleted agent and marks the tasks cancelled', async () => {
    const t = setup([
      { id: 'T1', workflow_id: 'w1' },
      { id: 'T2', workflow_id: 'w2' },
    ]);
    await handleAgentDeleted(t.deps, row({ agent_id: AGENT }));
    expect(t.getHandle.mock.calls.map((c) => c[0])).toEqual(['w1', 'w2']);
    expect(t.cancel).toHaveBeenCalledTimes(2);
    const updates = t.queries.filter((q) => q.sql.includes("status = 'cancelled'"));
    expect(updates.map((q) => q.params)).toEqual([['T1'], ['T2']]);
    const select = t.queries.find((q) => q.sql.includes('SELECT id, workflow_id'));
    expect(select?.params).toEqual([AGENT]);
  });

  it('tells each workflow it is cancelled because its agent was deleted, before it cancels it (#1476)', async () => {
    const t = setup([{ id: 'T1', workflow_id: 'w1' }]);
    await handleAgentDeleted(t.deps, row({ agent_id: AGENT }));
    expect(t.signal).toHaveBeenCalledWith(TASK_CANCEL_SIGNAL, { reason: 'agent_deleted' });
    expect(t.calls).toEqual(['signal', 'cancel']);
  });

  it('still cancels the workflow and marks the task when the reason signal fails (#1476)', async () => {
    const t = setup([{ id: 'T1', workflow_id: 'w1' }]);
    t.signal.mockRejectedValueOnce(new Error('signal timed out'));
    await handleAgentDeleted(t.deps, row({ agent_id: AGENT }));
    expect(t.cancel).toHaveBeenCalledTimes(1);
    const updates = t.queries.filter((q) => q.sql.includes("status = 'cancelled'"));
    expect(updates.map((q) => q.params)).toEqual([['T1']]);
  });

  it('purges the deleted agent plans once, after the cancels', async () => {
    const t = setup([{ id: 'T1', workflow_id: 'w1' }]);
    await handleAgentDeleted(t.deps, row({ agent_id: AGENT }));
    const purges = t.queries.filter((q) => q.sql.includes('runtime.purge_agent_plans'));
    expect(purges.map((q) => q.params)).toEqual([[AGENT]]);
    const sqls = t.queries.map((q) => q.sql);
    const cancelAt = sqls.map((s) => s.includes("status = 'cancelled'"));
    const purgeAt = sqls.findIndex((s) => s.includes('runtime.purge_agent_plans'));
    expect(cancelAt.lastIndexOf(true)).toBeGreaterThanOrEqual(0);
    expect(purgeAt).toBeGreaterThan(cancelAt.lastIndexOf(true));
  });

  it('purges the deleted agent work items once, after the plans', async () => {
    const t = setup([]);
    await handleAgentDeleted(t.deps, row({ agent_id: AGENT }));
    const sqls = t.queries.map((q) => q.sql);
    const items = t.queries.filter((q) => q.sql.includes('runtime.purge_agent_work_items'));
    expect(items.map((q) => q.params)).toEqual([[AGENT]]);
    const plansAt = sqls.findIndex((s) => s.includes('runtime.purge_agent_plans'));
    const itemsAt = sqls.findIndex((s) => s.includes('runtime.purge_agent_work_items'));
    expect(itemsAt).toBeGreaterThan(plansAt);
  });

  it('rejects when the work item purge fails so the event is retried', async () => {
    const t = setup([]);
    const query = vi.fn((sql: string) =>
      sql.includes('purge_agent_work_items')
        ? Promise.reject(new Error('purge failed'))
        : Promise.resolve({ rows: [] }),
    );
    const deps = {
      ...t.deps,
      pool: {
        connect: () => Promise.resolve({ query, release: () => undefined }),
      } as unknown as pg.Pool,
    };
    await expect(handleAgentDeleted(deps, row({ agent_id: AGENT }))).rejects.toThrow(
      'purge failed',
    );
  });

  it('rejects when the plan purge fails so the event is retried', async () => {
    const t = setup([]);
    const query = vi.fn((sql: string) =>
      sql.includes('purge_agent_plans')
        ? Promise.reject(new Error('purge failed'))
        : Promise.resolve({ rows: [] }),
    );
    const deps = {
      ...t.deps,
      pool: {
        connect: () => Promise.resolve({ query, release: () => undefined }),
      } as unknown as pg.Pool,
    };
    await expect(handleAgentDeleted(deps, row({ agent_id: AGENT }))).rejects.toThrow(
      'purge failed',
    );
  });

  it('selects tasks waiting on delegations so a fan-in coordinator is cancelled too', async () => {
    const t = setup([{ id: 'T1', workflow_id: 'w1' }]);
    await handleAgentDeleted(t.deps, row({ agent_id: AGENT }));
    const select = t.queries.find((q) => q.sql.includes('SELECT id, workflow_id'));
    expect(select?.sql).toContain("'awaiting_delegations'");
  });

  it('skips an invalid payload', async () => {
    const t = setup([{ id: 'T1', workflow_id: 'w1' }]);
    await handleAgentDeleted(t.deps, row({ nope: 1 }));
    expect(t.cancel).not.toHaveBeenCalled();
    expect(t.queries).toHaveLength(0);
  });

  it('still marks the task cancelled when the workflow already ended', async () => {
    const t = setup([{ id: 'T1', workflow_id: 'w1' }]);
    t.cancel.mockRejectedValueOnce(new Error('not found'));
    await handleAgentDeleted(t.deps, row({ agent_id: AGENT }));
    expect(t.queries.some((q) => q.sql.includes("status = 'cancelled'"))).toBe(true);
  });

  it('does not cancel when the Temporal client cannot', async () => {
    const t = setup([{ id: 'T1', workflow_id: 'w1' }], false);
    await handleAgentDeleted(t.deps, row({ agent_id: AGENT }));
    expect(t.cancel).not.toHaveBeenCalled();
  });
});
