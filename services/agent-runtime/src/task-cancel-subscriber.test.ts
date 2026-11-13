import { createLogger } from '@magnet/service-kit';
import { WorkflowNotFoundError } from '@temporalio/client';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { createTaskCancelSubscriber, handleTaskCancelRequested } from './task-cancel-subscriber.js';
import type { RoutingDeps } from './routing.js';
import type { SubscriberDeps } from './subscriber.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const T1 = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const T2 = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const EVENT_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const SELECT_SQL = 'SELECT t.id, t.workflow_id';

type OpenTask = { id: string; workflow_id: string; agent_id: string; thread_id: string | null };
const open = (id: string): OpenTask => ({
  id,
  workflow_id: `wf-${id}`,
  agent_id: AGENT,
  thread_id: 'TH',
});

/** Unfinished tasks the lookup returns (it filters finished ones in SQL); `closed` = mark result. */
function setup(tasks: OpenTask[], closed = true) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const client = {
    query: (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql.includes(SELECT_SQL)) return Promise.resolve({ rows: tasks });
      if (sql.includes('UPDATE runtime.task')) {
        return Promise.resolve({ rows: closed ? [{ id: params[0] }] : [] });
      }
      return Promise.resolve({ rows: [] });
    },
    release: () => undefined,
  };
  const cancel = vi.fn<() => Promise<unknown>>(() => Promise.resolve());
  const signal = vi.fn<(name: string, arg: unknown) => Promise<void>>(() => Promise.resolve());
  const getHandle = vi.fn<(id: string) => { signal: typeof signal; cancel: typeof cancel }>(() => ({
    signal,
    cancel,
  }));
  const deps = {
    pool: { connect: () => Promise.resolve(client) } as unknown as pg.Pool,
    logger: createLogger('test', 'silent'),
    temporal: { workflow: { start: vi.fn(), getHandle } },
    newId: () => EVENT_ID,
  } as unknown as RoutingDeps;
  const inserts = () => queries.filter((q) => q.sql.includes('INSERT INTO event_log.event'));
  return { deps, queries, cancel, signal, getHandle, inserts };
}

const row = (payload: object) => ({ id: 'E', user_id: USER, payload });
const request = (taskIds: string[]) => row({ taskIds, reason: 'user' });

describe('task.cancel_requested subscriber', () => {
  it('signals the reason and cancels each unfinished task workflow', async () => {
    const t = setup([open(T1), open(T2)]);
    await handleTaskCancelRequested(t.deps, request([T1, T2]));
    expect(t.getHandle.mock.calls.map((c) => c[0])).toEqual([`wf-${T1}`, `wf-${T2}`]);
    expect(t.signal.mock.calls).toEqual([
      ['taskCancelReason', { reason: 'user' }],
      ['taskCancelReason', { reason: 'user' }],
    ]);
    expect(t.cancel).toHaveBeenCalledTimes(2);
    // The workflow records the cancellation; the subscriber writes nothing itself.
    expect(t.queries.some((q) => q.sql.includes('UPDATE'))).toBe(false);
    expect(t.inserts()).toHaveLength(0);
  });

  it('looks the tasks up as the event user, only unfinished ones', async () => {
    const t = setup([]);
    await handleTaskCancelRequested(t.deps, request([T1]));
    const select = t.queries.find((q) => q.sql.includes(SELECT_SQL));
    expect(select?.params).toEqual([[T1], USER]);
    expect(select?.sql).toContain("'awaiting_delegations'");
    expect(select?.sql).not.toContain("'done'");
    expect(t.queries.some((q) => q.sql.includes('set_config'))).toBe(true);
  });

  it('does nothing for finished tasks', async () => {
    const t = setup([]);
    await handleTaskCancelRequested(t.deps, request([T1]));
    expect(t.getHandle).not.toHaveBeenCalled();
    expect(t.inserts()).toHaveLength(0);
  });

  it('skips an invalid payload without touching the database', async () => {
    for (const payload of [{ taskIds: [] }, { taskIds: ['nope'], reason: 'user' }, {}]) {
      const t = setup([open(T1)]);
      await handleTaskCancelRequested(t.deps, row(payload));
      expect(t.queries).toHaveLength(0);
      expect(t.cancel).not.toHaveBeenCalled();
    }
  });

  it('closes an unfinished task whose workflow is gone and records task.cancelled', async () => {
    const t = setup([open(T1)]);
    t.signal.mockRejectedValueOnce(new WorkflowNotFoundError('gone', `wf-${T1}`, undefined));
    await handleTaskCancelRequested(t.deps, request([T1]));
    const update = t.queries.find((q) => q.sql.includes('UPDATE runtime.task'));
    expect(update?.sql).toContain("status = 'cancelled'");
    expect(update?.params).toEqual([T1]);
    expect(t.inserts()).toHaveLength(1);
    const params = t.inserts()[0]?.params ?? [];
    expect(params.slice(0, 3)).toEqual([EVENT_ID, T1, 'task.cancelled']);
    expect(JSON.parse(String(params[3]))).toEqual({
      taskId: T1,
      agentId: AGENT,
      threadId: 'TH',
      reason: 'user',
    });
  });

  it('records no event when the gone task was closed meanwhile', async () => {
    const t = setup([open(T1)], false);
    t.cancel.mockRejectedValueOnce(new WorkflowNotFoundError('gone', `wf-${T1}`, undefined));
    await handleTaskCancelRequested(t.deps, request([T1]));
    expect(t.inserts()).toHaveLength(0);
  });

  it('leaves the task alone when the cancel fails for another reason', async () => {
    const t = setup([open(T1), open(T2)]);
    t.cancel.mockRejectedValueOnce(new Error('unavailable'));
    await handleTaskCancelRequested(t.deps, request([T1, T2]));
    expect(t.cancel).toHaveBeenCalledTimes(2);
    expect(t.queries.some((q) => q.sql.includes('UPDATE'))).toBe(false);
  });

  it('reports a handled and an invalid event as complete, so a replay can be skipped', async () => {
    const t = setup([open(T1)]);
    expect(await handleTaskCancelRequested(t.deps, request([T1]))).toBe(true);
    expect(await handleTaskCancelRequested(t.deps, row({}))).toBe(true);
  });

  it('does not handle the same event again when a drain re-reads it', async () => {
    const t = setup([open(T1)]);
    const events = [{ ...request([T1]), id: EVENT_ID }];
    const query = (sql: string) =>
      Promise.resolve({ rows: sql.includes('task.cancel_requested') ? events : [] });
    const pool = { query, connect: t.deps.pool.connect.bind(t.deps.pool) } as unknown as pg.Pool;
    const deps = { ...t.deps, pool } as unknown as SubscriberDeps;
    const sub = createTaskCancelSubscriber(deps);
    await sub.drain();
    await sub.drain();
    expect(t.cancel).toHaveBeenCalledTimes(1);
  });
});
