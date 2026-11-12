import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { createRuntimeActivities } from './activities.js';
import { agents, memory, tools } from './activities-fixtures.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const TERMINAL = ['done', 'failed', 'cancelled'];
const UNFINISHED = [
  'queued',
  'running',
  'awaiting_approval',
  'awaiting_control',
  'awaiting_delegations',
];

describe.skipIf(!DATABASE_URL)('setTaskStatus against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const agentId = ulid();
  const acts = createRuntimeActivities({ pool: runtime, memory, agents, tools });

  beforeAll(async () => {
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `taskstatus-${userId}`,
      ]);
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        agentId,
        userId,
      ]);
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  /** A task of the agent as the runtime writes one, already in `status`. */
  const taskIn = async (status: string | null): Promise<string> => {
    const id = ulid();
    await withUserContext(runtime, userId, (c) =>
      c.query(
        `INSERT INTO runtime.task
           (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
            source_event_id, requested_by, hop, correlation_id)
         VALUES ($1, $2, 'Respond to a message', $3, $4, $5, 'normal', 0, $6, 'user', 0, NULL)`,
        [id, agentId, status, `task-${id}`, userId, ulid()],
      ),
    );
    return id;
  };

  const statusOf = (taskId: string): Promise<string | null | undefined> =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query<{ status: string | null }>(
        'SELECT status FROM runtime.task WHERE id = $1',
        [taskId],
      );
      return r.rows[0]?.status;
    });

  /** The status of a task in `from` after the activity wrote `to`. */
  const after = async (from: string | null, to: string): Promise<string | null | undefined> => {
    const taskId = await taskIn(from);
    await acts.setTaskStatus({ userId, taskId, status: to });
    return statusOf(taskId);
  };

  it(
    'leaves a finished task as it is when an unfinished status is written',
    async () => {
      for (const from of TERMINAL) {
        for (const to of UNFINISHED) expect(await after(from, to), `${from} -> ${to}`).toBe(from);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'finishes an unfinished task and moves it between unfinished statuses',
    async () => {
      for (const from of UNFINISHED) {
        for (const to of [...TERMINAL, ...UNFINISHED]) {
          expect(await after(from, to), `${from} -> ${to}`).toBe(to);
        }
      }
      expect(await after(null, 'running')).toBe('running');
    },
    TIMEOUT_MS,
  );

  it(
    'moves a finished task to another final status',
    async () => {
      for (const from of TERMINAL) {
        for (const to of TERMINAL) expect(await after(from, to), `${from} -> ${to}`).toBe(to);
      }
    },
    TIMEOUT_MS,
  );
});
