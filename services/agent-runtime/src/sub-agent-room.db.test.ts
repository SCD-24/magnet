import { withUserContext } from '@magnet/db';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { prepareSubAgent } from './sub-agent.js';
import { collectSubAgentResult } from './sub-agent-lifecycle.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
// Every transaction this file opens takes the migration lock first, so it never runs beside one.
const MIGRATION_LOCK_KEY = 7_421_001;
const ANSWER = 'the report is in the shared folder';
const ALLOW = { outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome;

describe.skipIf(!DATABASE_URL)('a spawn in a room against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const agentId = ulid();
  const roomId = ulid();
  const roomTaskId = ulid();
  const correlationId = ulid();

  /** Run `fn` as the user in a committed transaction that takes the migration lock first. */
  const tx = <T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, userId, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      return fn(c);
    });

  const read = <T extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<T[]> =>
    tx(runtime, async (c) => (await c.query<T>(sql, params)).rows);

  /** The room's task as the runtime stores it: its task.created event names the room as thread. */
  beforeAll(async () => {
    const sourceEventId = ulid();
    await tx(admin, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `subagent-room-${userId}`,
      ]);
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        agentId,
        userId,
      ]);
      await c.query('INSERT INTO runtime.room (id, user_id, title) VALUES ($1, $2, $3)', [
        roomId,
        userId,
        'Team',
      ]);
      await c.query(
        "INSERT INTO runtime.room_member (room_id, user_id, agent_id, wake) VALUES ($1, $2, $3, 'all')",
        [roomId, userId, agentId],
      );
      await c.query(
        `INSERT INTO runtime.task
           (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
            source_event_id, requested_by, hop, correlation_id, inherited_taint)
         VALUES ($1, $2, 'room task', 'running', $3, $4, 'normal', 0, $5, 'user', 0, $6, $7)`,
        [roomTaskId, agentId, `task-${roomTaskId}`, userId, sourceEventId, correlationId, ['web']],
      );
      await c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, $2, 'task.created', $3, now(), $4, 'agent-runtime', 'system')`,
        [sourceEventId, roomTaskId, JSON.stringify({ threadId: roomId }), userId],
      );
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const prepare = prepareSubAgent({
    pool: runtime,
    agents: {
      getAgent: () =>
        Promise.resolve({
          definitionVersion: '1',
          tools: [
            { toolId: 'files', version: 1, actions: ['read'] },
            { toolId: 'rooms', version: 1, actions: ['read', 'post'] },
          ],
        }),
    },
    guard: { proposeAction: () => Promise.resolve(ALLOW) },
    newId: ulid,
    limits: { maxConcurrent: 20, maxDepth: 2, maxTotal: 50 },
  });

  it(
    'starts a child on its own thread, answers only the parent and never writes to the room',
    async () => {
      const requestId = ulid();
      const res = await prepare({
        ...{ userId, taskId: roomTaskId, parentAgentId: agentId, definitionVersion: '1' },
        ...{ requestId, threadId: roomId, input: { name: 'scout', brief: 'find the report' } },
      });
      if (res.status !== 'started') throw new Error(`not started: ${JSON.stringify(res)}`);
      expect(res.childInput.threadId).toBe(requestId);
      expect(res.childInput.threadId).not.toBe(roomId);
      // The workflow input carries the parent task's stored label, the request carrying none.
      expect(res.childInput.taint).toEqual(['web']);
      const rooms = await read('SELECT 1 FROM runtime.room WHERE id = $1', [
        res.childInput.threadId,
      ]);
      expect(rooms).toEqual([]);
      const child = await read<{ taint: string[]; corr: string; parent: string }>(
        `SELECT inherited_taint AS taint, correlation_id AS corr, parent_task_id AS parent
         FROM runtime.task WHERE id = $1`,
        [res.childTaskId],
      );
      expect(child).toEqual([{ taint: ['web'], corr: correlationId, parent: roomTaskId }]);

      // The child finishes: its own reply, on its own thread, is the answer the parent collects.
      const reply = JSON.stringify({
        ...{ taskId: res.childTaskId, threadId: requestId, agentId, text: ANSWER },
      });
      await tx(admin, (c) =>
        c.query(
          `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
           VALUES ($1, $2, $3, 'agent.reply', $4, now(), $5, 'agent-worker', 'untrusted')`,
          [...[ulid(), agentId, res.childTaskId], reply, userId],
        ),
      );
      const collected = await collectSubAgentResult({ pool: runtime })({
        ...{ userId, taskId: roomTaskId, parentAgentId: agentId, name: 'scout' },
        ...{ subAgentId: res.subAgentId, childTaskId: res.childTaskId, outcome: 'completed' },
      });
      expect(collected.isError).toBe(false);
      expect(collected.content).toContain(ANSWER);

      const posts = await read(
        `SELECT 1 FROM event_log.event
         WHERE type = 'agent.reply' AND task_id = $1 AND payload->>'threadId' = $2`,
        [res.childTaskId, roomId],
      );
      expect(posts).toEqual([]);
    },
    TIMEOUT_MS,
  );
});
