import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import { WorkflowNotFoundError } from '@temporalio/client';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { RoutingDeps } from './routing.js';
import { handleTaskCancelRequested } from './task-cancel-subscriber.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;

describe.skipIf(!DATABASE_URL)('task.cancel_requested subscriber against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const agentId = ulid();
  const threadId = ulid();

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const seedTask = (owner: string, status: string): Promise<string> => {
    const id = ulid();
    return withUserContext(admin, owner, async (c) => {
      await c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, goal, status, workflow_id, user_id, mode,
           delegation_depth, source_event_id, requested_by, hop)
         VALUES ($1, $2, 'g', $3, $4, $5, 'normal', 0, $6, 'user', 0)`,
        [id, agentId, status, `wf-${id}`, owner, ulid()],
      );
      await c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, $2, 'task.created', $3, now(), $4, 'agent-runtime', 'system')`,
        [ulid(), id, JSON.stringify({ taskId: id, threadId }), owner],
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

  const cancelledEvents = (id: string) =>
    withUserContext(admin, userId, async (c) => {
      const r = await c.query<{ payload: unknown }>(
        "SELECT payload FROM event_log.event WHERE task_id = $1 AND type = 'task.cancelled'",
        [id],
      );
      return r.rows.map((row) => row.payload);
    });

  it(
    "closes the user's own gone tasks once, and never another user's or a finished one",
    async () => {
      const gone = await seedTask(userId, 'running');
      const done = await seedTask(userId, 'done');
      const otherUser = ulid();
      const foreign = await seedTask(otherUser, 'running');
      const notFound = new WorkflowNotFoundError('gone', 'wf', undefined);
      const getHandle = vi.fn(() => ({
        signal: () => Promise.reject(notFound),
        cancel: () => Promise.reject(notFound),
      }));
      const deps = {
        pool: runtime,
        logger: createLogger('test', 'silent'),
        temporal: { workflow: { start: vi.fn(), getHandle } },
        newId: ulid,
      } as unknown as RoutingDeps;
      const row = {
        id: ulid(),
        user_id: userId,
        payload: { taskIds: [gone, done, foreign], reason: 'user' },
      };
      await handleTaskCancelRequested(deps, row);
      await handleTaskCancelRequested(deps, row);
      expect(getHandle.mock.calls).toEqual([[`wf-${gone}`]]);
      expect(await statusOf(userId, gone)).toBe('cancelled');
      expect(await statusOf(userId, done)).toBe('done');
      expect(await statusOf(otherUser, foreign)).toBe('running');
      expect(await cancelledEvents(gone)).toEqual([
        { taskId: gone, agentId, threadId, reason: 'user' },
      ]);
    },
    TIMEOUT_MS,
  );
});
