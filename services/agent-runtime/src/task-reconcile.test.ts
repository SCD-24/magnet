import type { Logger } from '@magnet/service-kit';
import { WorkflowNotFoundError } from '@temporalio/client';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskCancelRecord } from './task-cancel-record.js';
import type { WorkflowDescriber } from './task-reconcile.js';

/** The task row the closing step reads in the tenant's context; undefined: no longer unfinished. */
let taskRow: Record<string, unknown> | undefined;
const closed: TaskCancelRecord[] = [];
let closeKind = 'cancelled';
const contexts: string[] = [];

vi.mock('@magnet/db', () => ({
  withUserContext: async (
    _pool: unknown,
    userId: string,
    fn: (c: { query: () => Promise<{ rows: unknown[] }> }) => Promise<unknown>,
  ): Promise<unknown> => {
    contexts.push(userId);
    return fn({ query: async () => ({ rows: taskRow === undefined ? [] : [taskRow] }) });
  },
}));

vi.mock('./task-cancel-record.js', () => ({
  closeCancelledTask: async (_pool: unknown, _newId: unknown, record: TaskCancelRecord) => {
    closed.push(record);
    return { kind: closeKind };
  },
}));

const { classifyStatus, cutoffId, MAX_PER_PASS, reconcileTasks } =
  await import('./task-reconcile.js');
const { createTaskReconcileTimer } = await import('./task-reconcile-timer.js');

const USER = '01J0000000000000000000000A';
const TASK = '01J0000000000000000000000T';
const PARENT = '01J0000000000000000000000P';
const AGENT = '01J0000000000000000000000G';
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);

const logger = { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

/** A pool whose lister returns `rows` and records its parameters. */
function poolListing(rows: { id: string; user_id: string; workflow_id: string }[]) {
  const calls: unknown[][] = [];
  const pool = {
    query: async (_text: string, params: unknown[]) => {
      calls.push(params);
      return { rows };
    },
  } as unknown as pg.Pool;
  return { pool, calls };
}

/** A Temporal fake: describe answers by workflow id with a status name, or throws. */
function temporalOf(answers: Record<string, string | Error>): WorkflowDescriber & {
  asked: string[];
} {
  const asked: string[] = [];
  return {
    asked,
    workflow: {
      getHandle: (workflowId: string) => ({
        describe: async () => {
          asked.push(workflowId);
          const answer = answers[workflowId];
          if (answer === undefined || answer instanceof Error) throw answer ?? new Error('none');
          return { status: { name: answer } };
        },
      }),
    },
  };
}

const candidate = { id: TASK, user_id: USER, workflow_id: `task-${TASK}` };
const child: Record<string, unknown> = {
  id: TASK,
  agent_id: AGENT,
  parent_task_id: PARENT,
  thread_id: 'th1',
};
const settings = (mode: 'off' | 'log' | 'close') => ({
  mode,
  intervalMinutes: 15,
  minAgeMinutes: 15,
});

async function pass(mode: 'log' | 'close', status: string | Error, row = child) {
  taskRow = row;
  const { pool } = poolListing([candidate]);
  const temporal = temporalOf({ [candidate.workflow_id]: status });
  const result = await reconcileTasks(
    {
      pool,
      temporal,
      logger: logger as unknown as Logger,
      settings: settings(mode),
      now: () => NOW,
    },
    null,
  );
  return { result, temporal };
}

describe('classifyStatus', () => {
  it('treats only Cancelled and Terminated as proof the task will not finish', () => {
    expect(classifyStatus('CANCELLED')).toBe('closed_cancelled');
    expect(classifyStatus('TERMINATED')).toBe('closed_cancelled');
    expect(classifyStatus('RUNNING')).toBe('running');
    expect(classifyStatus('CONTINUED_AS_NEW')).toBe('running');
    for (const s of ['COMPLETED', 'FAILED', 'TIMED_OUT']) {
      expect(classifyStatus(s), s).toBe('ended_unclosed');
    }
    expect(classifyStatus('UNSPECIFIED')).toBe('unknown');
  });
});

describe('cutoffId', () => {
  it('sorts above ids created before the cutoff and below ids created after it', () => {
    const cutoff = NOW - 15 * 60_000;
    const id = cutoffId(cutoff);
    expect(id).toHaveLength(26);
    expect(cutoffId(cutoff - 1) < id).toBe(true);
    expect(id < cutoffId(cutoff + 1)).toBe(true);
  });
});

describe('reconcileTasks', () => {
  beforeEach(() => {
    closed.length = 0;
    contexts.length = 0;
    closeKind = 'cancelled';
    taskRow = undefined;
    for (const fn of Object.values(logger)) fn.mockClear();
  });

  it('passes the age cutoff, page size and resume point to the lister', async () => {
    const { pool, calls } = poolListing([]);
    await reconcileTasks(
      { pool, temporal: temporalOf({}), logger: logger as unknown as Logger, now: () => NOW },
      PARENT,
    );
    expect(calls).toEqual([[cutoffId(NOW - 15 * 60_000), MAX_PER_PASS, PARENT]]);
  });

  it('closes a child task of a Cancelled workflow as parent_cancelled, in its tenant', async () => {
    const { result } = await pass('close', 'CANCELLED');
    expect(result).toMatchObject({ examined: 1, closed: 1, failed: 0 });
    expect(closed).toEqual([
      {
        userId: USER,
        taskId: TASK,
        payload: { taskId: TASK, agentId: AGENT, threadId: 'th1', reason: 'parent_cancelled' },
      },
    ]);
    expect(contexts).toEqual([USER]);
  });

  it('closes a child task of a Terminated workflow', async () => {
    expect((await pass('close', 'TERMINATED')).result.closed).toBe(1);
    expect(closed).toHaveLength(1);
  });

  it('does not close a child whose workflow Temporal does not know (it may not have started yet), in either mode', async () => {
    const gone = new WorkflowNotFoundError('gone', 'task-x', undefined);
    for (const mode of ['log', 'close'] as const) {
      const { result } = await pass(mode, gone);
      expect(result, mode).toMatchObject({
        examined: 1,
        reported: 1,
        closed: 0,
        wouldClose: 0,
        failed: 0,
      });
    }
    expect(closed).toEqual([]);
    expect(contexts).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'task_reconcile.workflow_not_found', taskId: TASK }),
      expect.any(String),
    );
  });

  it('does not close an old child whose workflow is NotFound while its parent workflow is still running (#1478 F1)', async () => {
    taskRow = child;
    const { pool } = poolListing([candidate]);
    const gone = new WorkflowNotFoundError('gone', candidate.workflow_id, undefined);
    const temporal = temporalOf({ [`task-${PARENT}`]: 'RUNNING', [candidate.workflow_id]: gone });
    const result = await reconcileTasks(
      {
        pool,
        temporal,
        logger: logger as unknown as Logger,
        settings: settings('close'),
        now: () => NOW + 24 * 60 * 60_000,
      },
      null,
    );
    expect(result).toMatchObject({ examined: 1, reported: 1, closed: 0, failed: 0 });
    expect(closed).toEqual([]);
    expect(contexts).toEqual([]);
  });

  it('omits the thread id when the task has none', async () => {
    await pass('close', 'CANCELLED', { ...child, thread_id: null });
    expect(closed[0]?.payload).toEqual({
      taskId: TASK,
      agentId: AGENT,
      reason: 'parent_cancelled',
    });
  });

  it('in log mode says what it would close and writes nothing', async () => {
    const { result } = await pass('log', 'CANCELLED');
    expect(result).toMatchObject({ closed: 0, wouldClose: 1 });
    expect(closed).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'task_reconcile.would_close', taskId: TASK }),
      expect.any(String),
    );
  });

  it('leaves a task whose workflow is Running, in either mode', async () => {
    for (const mode of ['log', 'close'] as const) {
      const { result } = await pass(mode, 'RUNNING');
      expect(result).toMatchObject({ examined: 1, running: 1, closed: 0, wouldClose: 0 });
    }
    expect(closed).toEqual([]);
    expect(contexts).toEqual([]);
  });

  it('only reports Completed, Failed and TimedOut workflows with an unfinished row', async () => {
    for (const status of ['COMPLETED', 'FAILED', 'TIMED_OUT']) {
      const { result } = await pass('close', status);
      expect(result, status).toMatchObject({ reported: 1, closed: 0, failed: 0 });
    }
    expect(closed).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'task_reconcile.workflow_ended_unclosed',
        workflowStatus: 'FAILED',
      }),
      expect.any(String),
    );
  });

  it('leaves a top-level task of a closed workflow, since no cancel reason fits it', async () => {
    const { result } = await pass('close', 'CANCELLED', { ...child, parent_task_id: null });
    expect(result).toMatchObject({ reported: 1, closed: 0 });
    expect(closed).toEqual([]);
  });

  it('writes nothing for a task that finished while the pass ran', async () => {
    taskRow = undefined;
    const { pool } = poolListing([candidate]);
    const temporal = temporalOf({ [candidate.workflow_id]: 'CANCELLED' });
    const result = await reconcileTasks({
      pool,
      temporal,
      logger: logger as unknown as Logger,
      settings: settings('close'),
      now: () => NOW,
    });
    expect(result).toMatchObject({ alreadyEnded: 1, closed: 0 });
    expect(closed).toEqual([]);
  });

  it('counts a close that finds the task already ended or replied as not closed', async () => {
    for (const kind of ['finished', 'replied', 'silent']) {
      closeKind = kind;
      expect((await pass('close', 'CANCELLED')).result).toMatchObject({
        alreadyEnded: 1,
        closed: 0,
      });
    }
  });

  it('counts a Temporal error, leaves the row, and still handles the others', async () => {
    taskRow = child;
    const other = { id: PARENT, user_id: USER, workflow_id: `task-${PARENT}` };
    const { pool } = poolListing([candidate, other]);
    const temporal = temporalOf({
      [candidate.workflow_id]: new Error('unavailable: secret detail'),
      [other.workflow_id]: 'RUNNING',
    });
    const result = await reconcileTasks({
      pool,
      temporal,
      logger: logger as unknown as Logger,
      settings: settings('close'),
      now: () => NOW,
    });
    expect(result).toMatchObject({ examined: 2, failed: 1, running: 1, closed: 0 });
    expect(closed).toEqual([]);
    const logged = JSON.stringify(logger.error.mock.calls);
    expect(logged).toContain('task_reconcile.row_failed');
    expect(logged).not.toContain('secret detail');
  });

  it('describes by workflow id, once per row', async () => {
    const { temporal } = await pass('log', 'RUNNING');
    expect(temporal.asked).toEqual([`task-${TASK}`]);
  });

  it('resumes after the last row of a full page and starts over after a short one', async () => {
    const rows = Array.from({ length: MAX_PER_PASS }, (_, i) => ({
      id: `01J000000000000000000${String(i).padStart(5, '0')}`,
      user_id: USER,
      workflow_id: `wf-${String(i)}`,
    }));
    const answers = Object.fromEntries(rows.map((r) => [r.workflow_id, 'RUNNING']));
    const full = await reconcileTasks({
      pool: poolListing(rows).pool,
      temporal: temporalOf(answers),
      logger: logger as unknown as Logger,
      now: () => NOW,
    });
    expect(full.next).toBe(rows.at(-1)?.id);
    const short = await reconcileTasks({
      pool: poolListing(rows.slice(0, 3)).pool,
      temporal: temporalOf(answers),
      logger: logger as unknown as Logger,
      now: () => NOW,
    });
    expect(short.next).toBeNull();
  });
});

describe('createTaskReconcileTimer', () => {
  /** A pool that grants (or refuses) the advisory lock and lists `rows`. */
  function lockPool(got: boolean, rows: unknown[]): { pool: pg.Pool; released: boolean[] } {
    const released: boolean[] = [];
    const holder = {
      query: async (text: string) =>
        text.includes('pg_try_advisory_lock') ? { rows: [{ got }] } : { rows: [] },
      release: (broken: boolean) => released.push(broken),
    };
    const pool = { connect: async () => holder, query: async () => ({ rows }) };
    return { pool: pool as unknown as pg.Pool, released };
  }

  it('starts no timer in mode off, and skips a pass another replica holds', async () => {
    const { pool } = lockPool(false, []);
    const timer = createTaskReconcileTimer({
      pool,
      temporal: temporalOf({}),
      logger: logger as unknown as Logger,
      settings: settings('off'),
    });
    timer.start();
    timer.stop();
    expect(await timer.run()).toEqual({ skipped: true });
  });

  it('runs a pass under the lock, releases the session, and never throws', async () => {
    taskRow = child;
    const locked = lockPool(true, [candidate]);
    const timer = createTaskReconcileTimer({
      pool: locked.pool,
      temporal: temporalOf({ [candidate.workflow_id]: 'RUNNING' }),
      logger: logger as unknown as Logger,
      settings: settings('log'),
    });
    expect(await timer.run()).toMatchObject({ examined: 1, running: 1 });
    expect(locked.released).toEqual([false]);

    const failing = createTaskReconcileTimer({
      pool: { connect: async () => Promise.reject(new Error('down')) } as unknown as pg.Pool,
      temporal: temporalOf({}),
      logger: logger as unknown as Logger,
    });
    expect(await failing.run()).toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'task_reconcile.failed' }),
      expect.any(String),
    );
  });
});
