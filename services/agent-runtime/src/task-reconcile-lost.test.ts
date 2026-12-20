import type { Logger } from '@magnet/service-kit';
import { WorkflowNotFoundError } from '@temporalio/client';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LostTaskRecord } from './task-cancel-record.js';
import type { WorkflowDescriber } from './task-reconcile.js';

let taskRow: Record<string, unknown> | undefined;
const lostClosed: LostTaskRecord[] = [];
let lostOutcome = 'failed';

vi.mock('@magnet/db', () => ({
  withUserContext: async (
    _pool: unknown,
    _userId: string,
    fn: (c: { query: () => Promise<{ rows: unknown[] }> }) => Promise<unknown>,
  ): Promise<unknown> =>
    fn({ query: async () => ({ rows: taskRow === undefined ? [] : [taskRow] }) }),
}));

vi.mock('./task-cancel-record.js', () => ({
  closeCancelledTask: async () => ({ kind: 'cancelled' }),
  closeLostTask: async (_pool: unknown, _newId: unknown, record: LostTaskRecord) => {
    lostClosed.push(record);
    return lostOutcome;
  },
}));

const { cutoffId, reconcileTasks } = await import('./task-reconcile.js');

const USER = '01J0000000000000000000000A';
const TASK = '01J0000000000000000000000T';
const PARENT = '01J0000000000000000000000P';
const AGENT = '01J0000000000000000000000G';
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);

const logger = { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
const candidate = { id: TASK, user_id: USER, workflow_id: `task-${TASK}` };
const child = { id: TASK, agent_id: AGENT, parent_task_id: PARENT, thread_id: 'th1' };
const topLevel = { id: TASK, agent_id: AGENT, parent_task_id: null, thread_id: 'th1' };

function poolListing(rows: { id: string; user_id: string; workflow_id: string }[]): pg.Pool {
  return { query: async () => ({ rows }) } as unknown as pg.Pool;
}

function temporalOf(answers: Record<string, string | Error>): WorkflowDescriber {
  return {
    workflow: {
      getHandle(workflowId: string) {
        return {
          describe: async () => {
            const answer = answers[workflowId];
            if (answer instanceof Error) throw answer;
            return { status: { name: answer ?? 'RUNNING' } };
          },
        };
      },
    },
  };
}

function settings(mode: 'log' | 'close', notFoundMinAgeHours = 48) {
  return { mode, intervalMinutes: 15, minAgeMinutes: 15, notFoundMinAgeHours };
}

beforeEach(() => {
  taskRow = undefined;
  lostClosed.length = 0;
  lostOutcome = 'failed';
  logger.error.mockReset();
  logger.info.mockReset();
  logger.warn.mockReset();
  logger.debug.mockReset();
});

describe('reconcileTasks stale NotFound recovery', () => {
  const gone = new WorkflowNotFoundError('gone', candidate.workflow_id, undefined);
  const parentGone = new WorkflowNotFoundError('gone', `task-${PARENT}`, undefined);

  it('logs wouldClose in log mode and closes stale top-level tasks in close mode', async () => {
    taskRow = topLevel;
    const pool = poolListing([candidate]);
    const dry = await reconcileTasks({
      pool,
      temporal: temporalOf({ [candidate.workflow_id]: gone }),
      logger: logger as unknown as Logger,
      settings: settings('log'),
      now: () => NOW,
    });
    expect(dry).toMatchObject({ examined: 1, wouldClose: 1, closed: 0 });
    expect(lostClosed).toEqual([]);

    const closedTop = await reconcileTasks({
      pool,
      temporal: temporalOf({ [candidate.workflow_id]: gone }),
      logger: logger as unknown as Logger,
      settings: settings('close'),
      now: () => NOW,
    });
    expect(closedTop).toMatchObject({ examined: 1, closed: 1, failed: 0 });
    expect(lostClosed).toEqual([{ userId: USER, taskId: TASK, agentId: AGENT, threadId: 'th1' }]);
  });

  it('keeps child tasks while parent runs, closes orphaned children, and skips young tasks', async () => {
    taskRow = child;
    const pool = poolListing([candidate]);
    const held = await reconcileTasks({
      pool,
      temporal: temporalOf({ [candidate.workflow_id]: gone, [`task-${PARENT}`]: 'RUNNING' }),
      logger: logger as unknown as Logger,
      settings: settings('close'),
      now: () => NOW,
    });
    expect(held).toMatchObject({ examined: 1, reported: 1, closed: 0 });
    expect(lostClosed).toEqual([]);

    const orphan = await reconcileTasks({
      pool,
      temporal: temporalOf({ [candidate.workflow_id]: gone, [`task-${PARENT}`]: parentGone }),
      logger: logger as unknown as Logger,
      settings: settings('close'),
      now: () => NOW,
    });
    expect(orphan).toMatchObject({ examined: 1, closed: 1 });
    expect(lostClosed).toHaveLength(1);

    lostClosed.length = 0;
    const youngId = cutoffId(NOW - 12 * 3_600_000);
    const youngCandidate = { id: youngId, user_id: USER, workflow_id: `task-${youngId}` };
    const young = await reconcileTasks({
      pool: poolListing([youngCandidate]),
      temporal: temporalOf({ [youngCandidate.workflow_id]: gone }),
      logger: logger as unknown as Logger,
      settings: settings('close'),
      now: () => NOW,
    });
    expect(young).toMatchObject({ examined: 1, reported: 1, closed: 0 });
    expect(lostClosed).toEqual([]);
  });
});
