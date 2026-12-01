import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { collectSubAgentResult } from './sub-agent-lifecycle.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
// Every transaction this file opens takes the migration lock first, so it never runs beside one.
const MIGRATION_LOCK_KEY = 7_421_001;

describe.skipIf(!DATABASE_URL)('sub-agent wrap-up relay against postgres (#884)', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const agentId = ulid();

  const tx = <T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, userId, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      return fn(c);
    });

  beforeAll(async () => {
    await tx(admin, async (c) => {
      const user = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
      await c.query(user, [userId, `relay-${userId}`]);
      const agent = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
      await c.query(agent, [agentId, userId]);
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const insertTask = (c: pg.PoolClient, id: string, parent: string | null) =>
    c.query(
      `INSERT INTO runtime.task
         (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
          source_event_id, requested_by, hop, correlation_id, parent_task_id)
       VALUES ($1, $2, 'Complete a task delegated by agent', 'running', $3, $4, 'normal', $5, $6, $7, 0, NULL, $8)`,
      [
        ...[id, agentId, `task-${id}`, userId, parent === null ? 0 : 1, ulid()],
        ...[parent === null ? 'user' : `agent:${agentId}`, parent],
      ],
    );

  /** A running lead task with one running sub-agent and its child task, as prepareSubAgent leaves them. */
  const seed = async () => {
    const ids = { root: ulid(), subAgentId: ulid(), childTaskId: ulid() };
    await tx(runtime, async (c) => {
      await insertTask(c, ids.root, null);
      await insertTask(c, ids.childTaskId, ids.root);
      await c.query(
        `INSERT INTO runtime.sub_agent
           (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, depth, name, brief,
            tools_ceiling, skills, status)
         VALUES ($1, $2, $3, $4, $4, $5, 1, 'researcher', 'do the work', '[]', '[]', 'running')`,
        [ids.subAgentId, userId, agentId, ids.root, ids.childTaskId],
      );
    });
    return ids;
  };

  it(
    'a timed-out sub-agent asked to wrap up relays only its reply written after the request, as an error',
    async () => {
      const ids = await seed();
      const reply = { taskId: ids.childTaskId, threadId: ulid(), agentId };
      // Offsets are database time: the reply rows are placed around the request by the same clock.
      const put = (payload: object, offset: string) =>
        tx(admin, (c) =>
          c.query(
            `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
             VALUES ($1, $2, $3, 'agent.reply', $4, now() + $5::interval, $6, 'agent-worker', 'untrusted')`,
            [ulid(), agentId, ids.childTaskId, JSON.stringify(payload), offset, userId],
          ),
        );
      const input = {
        ...{ userId, taskId: ids.root, parentAgentId: agentId, name: 'researcher' },
        ...{ subAgentId: ids.subAgentId, childTaskId: ids.childTaskId },
        outcome: 'timed_out' as const,
      };
      const collect = collectSubAgentResult({ pool: runtime });
      await put({ ...reply, text: 'ordinary answer before' }, '-1 minute');
      await tx(admin, (c) =>
        c.query('UPDATE runtime.task SET wrap_up_requested_at = now() WHERE id = $1', [
          ids.childTaskId,
        ]),
      );
      // Asked, but the only reply is from before the request: the fixed text.
      const first = await collect(input);
      expect(first.isError).toBe(true);
      expect(first.content).toMatch(/^sub-agent researcher did not finish in time; it was asked/);
      expect(first.content).not.toContain('ordinary answer before');
      // Later rows: the newest matching reply counts; a room post never does.
      await put({ ...reply, text: 'older after request' }, '1 minute');
      await put({ ...reply, text: 'newest after request', taint: ['web'] }, '2 minutes');
      await put({ ...reply, text: 'room post after', via: 'room_post' }, '3 minutes');
      const relayed = await collect(input);
      expect(relayed).toMatchObject({ isError: true, taint: ['web'] });
      expect(relayed.content).toMatch(
        /^Platform note: sub-agent researcher was asked to wrap up and was cancelled before it finished; its last reply follows\.\n/,
      );
      expect(relayed.content).toContain('newest after request');
      expect(relayed.content).not.toMatch(/older after request|ordinary answer before|room post/);
    },
    TIMEOUT_MS,
  );
});
