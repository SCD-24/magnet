import { createLogger } from '@magnet/service-kit';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { handleAgentDeleted } from './agent-deleted-subscriber.js';
import type { RoutingDeps } from './routing.js';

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
  const getHandle = vi.fn<(id: string) => { signal: () => Promise<void>; cancel: typeof cancel }>(
    () => ({ signal: () => Promise.resolve(), cancel }),
  );
  const deps = {
    pool: { connect: () => Promise.resolve(client) } as unknown as pg.Pool,
    logger: createLogger('test', 'silent'),
    temporal: { workflow: { start: vi.fn(), ...(withHandle ? { getHandle } : {}) } },
  } as unknown as RoutingDeps;
  return { deps, queries, cancel, getHandle };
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
