import { createLogger } from '@magnet/service-kit';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { handleControlChange } from './control-subscriber.js';
import type { RoutingDeps } from './routing.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAW';

function setup(workflowIds: string[], withHandle = true) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const client = {
    query: (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      const rows = sql.includes('FROM runtime.task')
        ? workflowIds.map((w) => ({ workflow_id: w }))
        : [];
      return Promise.resolve({ rows });
    },
    release: () => undefined,
  };
  const signal = vi.fn<(name: string, arg: unknown) => Promise<void>>(() => Promise.resolve());
  const getHandle = vi.fn<(id: string) => { signal: typeof signal }>(() => ({ signal }));
  const deps = {
    pool: { connect: () => Promise.resolve(client) } as unknown as pg.Pool,
    logger: createLogger('test', 'silent'),
    temporal: { workflow: { start: vi.fn(), ...(withHandle ? { getHandle } : {}) } },
  } as unknown as RoutingDeps;
  return { deps, queries, signal, getHandle };
}

const row = (from: string, to: string, payload: object = {}) => ({
  id: 'E',
  user_id: USER,
  payload: { agent_id: AGENT, from, to, ...payload },
});

describe('control release subscriber', () => {
  it('signals the agent’s running workflows when the user hands the computer back', async () => {
    const t = setup(['task-1', 'task-2']);
    await handleControlChange(t.deps, row('user', 'agent'));
    expect(t.getHandle.mock.calls.map((c) => c[0])).toEqual(['task-1', 'task-2']);
    expect(t.signal).toHaveBeenCalledWith('controlReleased', { agentId: AGENT });
    const select = t.queries.find((q) => q.sql.includes('FROM runtime.task'));
    expect(select?.params).toEqual([AGENT]);
  });

  it('signals on a viewer-gone return from handoff_pending', async () => {
    const t = setup(['task-1']);
    await handleControlChange(t.deps, row('handoff_pending', 'agent'));
    expect(t.signal).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['user', 'hand_back'],
    ['handoff_pending', 'hand_back'],
    ['user', 'idle_timeout'],
    ['handoff_pending', 'idle_timeout'],
    ['handoff_pending', 'viewer_gone_timeout'],
  ])('signals on %s -> agent with reason %s', async (from, reason) => {
    const t = setup(['task-1']);
    await handleControlChange(t.deps, row(from, 'agent', { reason }));
    expect(t.signal).toHaveBeenCalledWith('controlReleased', { agentId: AGENT });
  });

  it('signals only running and awaiting_control tasks, never awaiting_approval ones', async () => {
    const t = setup(['task-1']);
    await handleControlChange(t.deps, row('user', 'agent'));
    const select = t.queries.find((q) => q.sql.includes('FROM runtime.task'));
    expect(select?.sql).toContain("status IN ('running', 'awaiting_control')");
    expect(select?.sql).not.toContain('awaiting_approval');
  });

  it('ignores changes that do not give the computer back to the agent', async () => {
    const t = setup(['task-1']);
    await handleControlChange(t.deps, row('agent', 'user'));
    await handleControlChange(t.deps, row('agent', 'requested'));
    await handleControlChange(t.deps, row('user', 'user'));
    expect(t.signal).not.toHaveBeenCalled();
    expect(t.queries).toHaveLength(0);
  });

  it('skips an invalid payload and survives a failed signal', async () => {
    const t = setup(['task-1', 'task-2']);
    await handleControlChange(t.deps, { id: 'E', user_id: USER, payload: { nope: 1 } });
    expect(t.signal).not.toHaveBeenCalled();
    t.signal.mockRejectedValueOnce(new Error('not found'));
    await handleControlChange(t.deps, row('user', 'agent'));
    expect(t.signal).toHaveBeenCalledTimes(2);
  });

  it('does nothing when the Temporal client cannot signal', async () => {
    const t = setup(['task-1'], false);
    await handleControlChange(t.deps, row('user', 'agent'));
    expect(t.signal).not.toHaveBeenCalled();
  });
});
