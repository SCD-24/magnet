import { Code, ConnectError } from '@connectrpc/connect';
import { VmState } from '@magnet/guard-proto';
import { createLogger } from '@magnet/service-kit';
import { WorkflowNotFoundError } from '@temporalio/client';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  createAccountErasureSubscriber,
  handleAccountErasureRequested,
} from './account-erasure-subscriber.js';
import type { ErasureComputerClient } from './account-erasure-vms.js';
import type { RoutingDeps } from './routing.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const EVENT_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const SELECT_SQL = 'SELECT t.id, t.workflow_id';
const ids = [
  '01ARZ3NDEKTSV4RRFFQ69G5FB1',
  '01ARZ3NDEKTSV4RRFFQ69G5FB2',
  '01ARZ3NDEKTSV4RRFFQ69G5FB3',
];

const open = (id: string) => ({
  id,
  workflow_id: `wf-${id}`,
  agent_id: AGENT,
  thread_id: 'TH',
});

/** Pages of unfinished tasks the lookup returns, one page per call, then none. */
function setup(pages: ReturnType<typeof open>[][]) {
  const queries: { sql: string; params: unknown[] }[] = [];
  let page = 0;
  const client = {
    query: (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql.includes(SELECT_SQL)) return Promise.resolve({ rows: pages[page++] ?? [] });
      if (sql.includes('UPDATE runtime.task'))
        return Promise.resolve({ rows: [{ id: params[0] }] });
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
  const selects = () => queries.filter((q) => q.sql.includes(SELECT_SQL));
  return { deps, queries, selects, cancel, signal, getHandle };
}

const event = { id: 'E', user_id: USER, payload: { request_id: 'R', grace_until: 'x' } };

describe('account.erasure_requested subscriber', () => {
  it("signals the user reason and cancels every unfinished task of the user's agents", async () => {
    const [a, b, c] = ids as [string, string, string];
    const t = setup([[open(a), open(b)], [open(c)]]);
    expect(await handleAccountErasureRequested(t.deps, event)).toBe(true);
    expect(t.getHandle.mock.calls.map((x) => x[0])).toEqual([`wf-${a}`, `wf-${b}`, `wf-${c}`]);
    expect(t.signal.mock.calls).toEqual(ids.map(() => ['taskCancelReason', { reason: 'user' }]));
    expect(t.cancel).toHaveBeenCalledTimes(3);
  });

  it('reads the tasks as the event user, page by page after the last id, unfinished only', async () => {
    const [a, b] = ids as [string, string];
    const t = setup([[open(a), open(b)]]);
    await handleAccountErasureRequested(t.deps, event);
    expect(t.selects().map((q) => q.params)).toEqual([
      [USER, ''],
      [USER, b],
    ]);
    const sql = t.selects()[0]?.sql ?? '';
    expect(sql).toContain("'awaiting_delegations'");
    expect(sql).not.toContain("'done'");
    expect(sql).toContain('ORDER BY t.id');
    expect(t.queries.some((q) => q.sql.includes('set_config'))).toBe(true);
  });

  it('does nothing when the user has no unfinished task', async () => {
    const t = setup([]);
    expect(await handleAccountErasureRequested(t.deps, event)).toBe(true);
    expect(t.getHandle).not.toHaveBeenCalled();
  });

  it('closes a task whose workflow is gone, and goes on after a cancel that fails', async () => {
    const [a, b] = ids as [string, string];
    const t = setup([[open(a), open(b)]]);
    t.signal.mockRejectedValueOnce(new WorkflowNotFoundError('gone', `wf-${a}`, undefined));
    t.cancel.mockRejectedValueOnce(new Error('unavailable'));
    await handleAccountErasureRequested(t.deps, event);
    const update = t.queries.find((q) => q.sql.includes('UPDATE runtime.task'));
    expect(update?.params).toEqual([a]);
    expect(t.getHandle).toHaveBeenCalledTimes(2);
    // The failed one is not read again: the next page starts after its id.
    expect(t.selects().map((q) => q.params[1])).toEqual(['', b]);
  });

  it('throws a database failure, so the subscriber retries the event', async () => {
    const t = setup([]);
    const failing = {
      ...t.deps,
      pool: { connect: () => Promise.reject(new Error('db down')) } as unknown as pg.Pool,
    };
    await expect(handleAccountErasureRequested(failing, event)).rejects.toThrow('db down');
  });

  it('reads only the user-trust events Platform API appended', async () => {
    const queries: string[] = [];
    const pool = {
      query: (sql: string) => {
        queries.push(sql);
        return Promise.resolve({ rows: [], rowCount: 0 });
      },
    } as unknown as pg.Pool;
    const deps = { pool, logger: createLogger('test', 'silent') };
    await createAccountErasureSubscriber(deps as never).drain();
    const batch = queries.find((q) => q.includes('FROM event_log.event')) ?? '';
    expect(batch).toContain("type = 'account.erasure_requested'");
    expect(batch).toContain("trust = 'user' AND source = 'platform-api'");
  });
});

describe('account.erasure_requested subscriber: VMs', () => {
  const [A1, A2] = ['01ARZ3NDEKTSV4RRFFQ69G5FC1', '01ARZ3NDEKTSV4RRFFQ69G5FC2'];

  /** A computer client over per-agent VM states; an agent missing from `states` has no VM. */
  function computerWith(states: Record<string, VmState>) {
    const getStatus = vi.fn<(req: { agentId: string }, o: unknown) => Promise<object>>((req) =>
      states[req.agentId] === undefined
        ? Promise.reject(new ConnectError('vm_not_found', Code.NotFound))
        : Promise.resolve({ state: states[req.agentId] }),
    );
    const sleep = vi.fn<(req: { userId: string; agentId: string }, o: unknown) => Promise<object>>(
      () => Promise.resolve({}),
    );
    return { getStatus, sleep, client: { getStatus, sleep } as unknown as ErasureComputerClient };
  }

  /** The tasks lookup answers nothing; the agent lookup answers `agents`. */
  function withAgents(agents: string[]) {
    const t = setup([]);
    const base = t.deps.pool;
    const pool = {
      connect: async () => {
        const client = await base.connect();
        const query = client.query.bind(client) as (s: string, p: unknown[]) => unknown;
        return {
          query: (sql: string, p: unknown[] = []) =>
            sql.includes('FROM registry.agent')
              ? Promise.resolve({ rows: agents.map((id) => ({ id })) })
              : query(sql, p),
          release: () => undefined,
        };
      },
    } as unknown as pg.Pool;
    return { ...t, deps: { ...t.deps, pool } };
  }

  it('pauses a running VM of each agent of the user, once per agent', async () => {
    const c = computerWith({ [A1]: VmState.RUNNING, [A2]: VmState.RUNNING });
    const t = withAgents([A1, A2]);
    expect(await handleAccountErasureRequested(t.deps, event, c.client)).toBe(true);
    expect(c.sleep.mock.calls.map((x) => x[0])).toEqual([
      { userId: USER, agentId: A1 },
      { userId: USER, agentId: A2 },
    ]);
    expect(c.getStatus.mock.calls[0]?.[1]).toEqual({ timeoutMs: 5_000 });
    expect(c.sleep.mock.calls[0]?.[1]).toEqual({ timeoutMs: 60_000 });
  });

  it('pauses a shared VM once: the second agent finds it already paused', async () => {
    const c = computerWith({ [A1]: VmState.RUNNING, [A2]: VmState.RUNNING });
    c.getStatus.mockImplementationOnce(() => Promise.resolve({ state: VmState.RUNNING }));
    c.getStatus.mockImplementationOnce(() => Promise.resolve({ state: VmState.PAUSED }));
    await handleAccountErasureRequested(withAgents([A1, A2]).deps, event, c.client);
    expect(c.sleep).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['paused', VmState.PAUSED],
    ['hibernated', VmState.HIBERNATED],
    ['archived', VmState.ARCHIVED],
    ['failed', VmState.FAILED],
  ])('leaves a %s VM alone', async (_name, state) => {
    const c = computerWith({ [A1]: state });
    await handleAccountErasureRequested(withAgents([A1]).deps, event, c.client);
    expect(c.sleep).not.toHaveBeenCalled();
  });

  it('skips an agent with no VM', async () => {
    const c = computerWith({ [A2]: VmState.RUNNING });
    await handleAccountErasureRequested(withAgents([A1, A2]).deps, event, c.client);
    expect(c.sleep.mock.calls.map((x) => x[0].agentId)).toEqual([A2]);
  });

  /** Deps whose alerts are recorded. */
  function alerting(agents: string[]) {
    const alerts = { record: vi.fn<(event: string, fields: Record<string, unknown>) => void>() };
    const t = withAgents(agents);
    return { ...t, alerts, deps: { ...t.deps, alerts } as RoutingDeps };
  }

  it('alerts and completes for a VM that is still starting, so the cursor moves on', async () => {
    const c = computerWith({ [A1]: VmState.STARTING });
    const t = alerting([A1]);
    await expect(handleAccountErasureRequested(t.deps, event, c.client)).resolves.toBe(true);
    expect(c.sleep).not.toHaveBeenCalled();
    expect(t.alerts.record).toHaveBeenCalledWith('account_erasure.vm_pause_failed', {
      userId: USER,
      agentId: A1,
      code: 'vm_starting',
    });
  });

  it('accepts a VM that left RUNNING between the status and the sleep', async () => {
    const c = computerWith({ [A1]: VmState.RUNNING });
    c.sleep.mockRejectedValueOnce(new ConnectError('moved', Code.FailedPrecondition));
    const t = alerting([A1]);
    await expect(handleAccountErasureRequested(t.deps, event, c.client)).resolves.toBe(true);
    expect(t.alerts.record).not.toHaveBeenCalled();
  });

  it.each([Code.Unavailable, Code.PermissionDenied, Code.DeadlineExceeded])(
    'alerts and completes when sleep answers code %s',
    async (code) => {
      const c = computerWith({ [A1]: VmState.RUNNING });
      c.sleep.mockRejectedValueOnce(new ConnectError('boom secret detail', code));
      const t = alerting([A1]);
      await expect(handleAccountErasureRequested(t.deps, event, c.client)).resolves.toBe(true);
      expect(t.alerts.record).toHaveBeenCalledWith('account_erasure.vm_pause_failed', {
        userId: USER,
        agentId: A1,
        code: Code[code],
      });
    },
  );

  it('alerts and completes when the status call fails other than NotFound', async () => {
    const c = computerWith({ [A1]: VmState.RUNNING });
    c.getStatus.mockRejectedValueOnce(new ConnectError('down', Code.Unavailable));
    const t = alerting([A1]);
    await expect(handleAccountErasureRequested(t.deps, event, c.client)).resolves.toBe(true);
    expect(t.alerts.record).toHaveBeenCalledTimes(1);
  });

  it('still pauses the other agents VMs after one failed', async () => {
    const c = computerWith({ [A1]: VmState.RUNNING, [A2]: VmState.RUNNING });
    c.sleep.mockRejectedValueOnce(new ConnectError('down', Code.Unavailable));
    const t = alerting([A1, A2]);
    await expect(handleAccountErasureRequested(t.deps, event, c.client)).resolves.toBe(true);
    expect(c.sleep.mock.calls.map((x) => x[0].agentId)).toEqual([A1, A2]);
    expect(t.alerts.record).toHaveBeenCalledTimes(1);
  });

  it('writes the alert to the error log when no recorder is injected', async () => {
    const c = computerWith({ [A1]: VmState.STARTING });
    const t = withAgents([A1]);
    const error = vi.spyOn(t.deps.logger, 'error');
    await expect(handleAccountErasureRequested(t.deps, event, c.client)).resolves.toBe(true);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'account_erasure.vm_pause_failed', alert: true }),
      'account_erasure.vm_pause_failed',
    );
  });

  it('throws when the agents cannot be read, so the event is retried', async () => {
    const c = computerWith({});
    const t = setup([]);
    const deps = {
      ...t.deps,
      pool: { connect: () => Promise.reject(new Error('db down')) } as unknown as pg.Pool,
    };
    await expect(handleAccountErasureRequested(deps, event, c.client)).rejects.toThrow('db down');
  });

  it('leaves the VMs and does not read agents when no computer client is wired', async () => {
    const t = withAgents([A1]);
    const reads = vi.spyOn(t.deps.pool, 'connect');
    await expect(handleAccountErasureRequested(t.deps, event)).resolves.toBe(true);
    const agentRead = reads.mock.results.length;
    // only the tasks page read ran (one connection), no registry.agent read
    expect(agentRead).toBe(1);
  });

  it('pauses the VMs only after every task of the user was cancelled', async () => {
    const order: string[] = [];
    const c = computerWith({ [A1]: VmState.RUNNING });
    c.sleep.mockImplementation(() => {
      order.push('sleep');
      return Promise.resolve({});
    });
    const t = setup([[open(ids[0] as string)]]);
    t.cancel.mockImplementation(() => {
      order.push('cancel');
      return Promise.resolve();
    });
    const pool = t.deps.pool;
    const deps = {
      ...t.deps,
      pool: {
        connect: async () => {
          const client = await pool.connect();
          const query = client.query.bind(client) as (s: string, p: unknown[]) => unknown;
          return {
            query: (sql: string, p: unknown[] = []) =>
              sql.includes('FROM registry.agent')
                ? Promise.resolve({ rows: [{ id: A1 }] })
                : query(sql, p),
            release: () => undefined,
          };
        },
      } as unknown as pg.Pool,
    };
    await handleAccountErasureRequested(deps, event, c.client);
    expect(order).toEqual(['cancel', 'sleep']);
  });
});
