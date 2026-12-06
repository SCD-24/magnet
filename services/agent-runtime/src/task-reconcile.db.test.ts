import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import { WorkflowNotFoundError } from '@temporalio/client';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import { reconcileTasks } from './task-reconcile.js';
import type { WorkflowDescriber } from './task-reconcile.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const HOUR_MS = 3_600_000;

describe.skipIf(!DATABASE_URL)('task reconciler against postgres (#1476, 0317)', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const logger = createLogger('test', 'silent');
  const agentId = ulid();
  const settings = (mode: 'log' | 'close') => ({ mode, intervalMinutes: 15, minAgeMinutes: 15 });

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  /** An unfinished task created `ageMs` ago, with its task.created; `parent` makes it a child. */
  const seed = (
    owner: string,
    ageMs: number,
    parent: string | null,
    status = 'awaiting_delegations',
  ) => {
    const id = ulid(Date.now() - ageMs);
    return withUserContext(admin, owner, async (c) => {
      await c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, parent_task_id, goal, status, workflow_id,
           user_id, mode, delegation_depth, source_event_id, requested_by, hop)
         VALUES ($1, $2, $3, 'g', $4, $5, $6, 'normal', 0, $7, 'user', 0)`,
        [id, agentId, parent, status, `task-${id}`, owner, ulid()],
      );
      await c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, $2, 'task.created', $3, now(), $4, 'agent-runtime', 'system')`,
        [ulid(), id, JSON.stringify({ taskId: id, threadId: 'th' }), owner],
      );
      return id;
    });
  };

  const statusOf = (owner: string, id: string) =>
    withUserContext(admin, owner, async (c) => {
      const r = await c.query<{ status: string }>('SELECT status FROM runtime.task WHERE id = $1', [
        id,
      ]);
      return r.rows[0]?.status;
    });

  const cancelledEvents = (owner: string, id: string) =>
    withUserContext(admin, owner, async (c) => {
      const r = await c.query<{ payload: { reason: string } }>(
        "SELECT payload FROM event_log.event WHERE task_id = $1 AND type = 'task.cancelled'",
        [id],
      );
      return r.rows.map((row) => row.payload.reason);
    });

  const temporalOf = (answers: Map<string, string>): WorkflowDescriber => ({
    workflow: {
      getHandle: (workflowId) => ({
        describe: async () => {
          const status = answers.get(workflowId);
          if (status === undefined) throw new WorkflowNotFoundError('gone', workflowId, undefined);
          return { status: { name: status } };
        },
      }),
    },
  });

  it('closes only old child tasks of a closed workflow, across tenants, once', async () => {
    const [a, b] = [ulid(), ulid()];
    const parentA = await seed(a, 3 * HOUR_MS, null);
    const cancelled = await seed(a, HOUR_MS, parentA);
    const terminated = await seed(b, HOUR_MS, parentA);
    const gone = await seed(b, HOUR_MS, parentA);
    const running = await seed(a, HOUR_MS, parentA);
    const young = await seed(a, 60_000, parentA);
    const topLevel = await seed(a, HOUR_MS, null);
    const finished = await seed(a, HOUR_MS, parentA, 'done');
    const failed = await seed(a, HOUR_MS, parentA);
    const answers = new Map([
      [`task-${parentA}`, 'RUNNING'],
      [`task-${cancelled}`, 'CANCELLED'],
      [`task-${terminated}`, 'TERMINATED'],
      [`task-${running}`, 'RUNNING'],
      [`task-${young}`, 'CANCELLED'],
      [`task-${topLevel}`, 'CANCELLED'],
      [`task-${finished}`, 'CANCELLED'],
      [`task-${failed}`, 'FAILED'],
    ]);
    const deps = { pool: runtime, temporal: temporalOf(answers), logger };

    const dry = await reconcileTasks({ ...deps, settings: settings('log') });
    expect(dry.closed).toBe(0);
    expect(await statusOf(a, cancelled)).toBe('awaiting_delegations');

    // Resume from this test's own rows: other tests' rows in the shared database are not ours.
    const first = await reconcileTasks({ ...deps, settings: settings('close') });
    expect(first.closed).toBeGreaterThanOrEqual(2);
    expect(await statusOf(a, cancelled)).toBe('cancelled');
    expect(await statusOf(b, terminated)).toBe('cancelled');
    expect(await statusOf(b, gone)).toBe('awaiting_delegations');
    expect(await cancelledEvents(b, gone)).toEqual([]);
    expect(await cancelledEvents(a, cancelled)).toEqual(['parent_cancelled']);

    expect(await statusOf(a, running)).toBe('awaiting_delegations');
    expect(await statusOf(a, young)).toBe('awaiting_delegations');
    expect(await statusOf(a, topLevel)).toBe('awaiting_delegations');
    expect(await statusOf(a, failed)).toBe('awaiting_delegations');
    expect(await statusOf(a, finished)).toBe('done');
    expect(await cancelledEvents(a, finished)).toEqual([]);

    const again = await reconcileTasks({ ...deps, settings: settings('close') });
    expect(again.closed).toBe(0);
    expect(await cancelledEvents(a, cancelled)).toEqual(['parent_cancelled']);
  }, 60_000);

  it('lists nothing for a NULL cutoff, and ids only', async () => {
    const none = await runtime.query(
      'SELECT * FROM runtime.task_reconcile_candidates(NULL, 10, NULL)',
    );
    expect(none.rows).toEqual([]);
    const some = await runtime.query(
      'SELECT * FROM runtime.task_reconcile_candidates($1, 1, NULL)',
      ['7ZZZZZZZZZZZZZZZZZZZZZZZZZ'],
    );
    for (const row of some.rows)
      expect(Object.keys(row).sort()).toEqual(['id', 'user_id', 'workflow_id']);
  });
});
