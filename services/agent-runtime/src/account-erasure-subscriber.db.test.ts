import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import { WorkflowNotFoundError } from '@temporalio/client';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { handleAccountErasureRequested } from './account-erasure-subscriber.js';
import type { RoutingDeps } from './routing.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;

describe.skipIf(!DATABASE_URL)('account.erasure_requested subscriber against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const seedTask = (owner: string, agentId: string, status: string): Promise<string> => {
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
        [ulid(), id, JSON.stringify({ taskId: id, threadId: ulid() }), owner],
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

  it(
    "cancels all of the user's unfinished tasks, across agents and pages, never another user's",
    async () => {
      const userId = ulid();
      const [agentA, agentB] = [ulid(), ulid()];
      const mine = [
        await seedTask(userId, agentA, 'running'),
        await seedTask(userId, agentB, 'queued'),
        await seedTask(userId, agentB, 'awaiting_approval'),
      ];
      const done = await seedTask(userId, agentA, 'done');
      const otherUser = ulid();
      const foreign = await seedTask(otherUser, ulid(), 'running');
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
      const row = { id: ulid(), user_id: userId, payload: { request_id: ulid() } };
      await handleAccountErasureRequested(deps, row);
      await handleAccountErasureRequested(deps, row);
      expect(getHandle.mock.calls.map((c) => String((c as unknown[])[0])).sort()).toEqual(
        mine.map((id) => `wf-${id}`).sort(),
      );
      for (const id of mine) expect(await statusOf(userId, id)).toBe('cancelled');
      expect(await statusOf(userId, done)).toBe('done');
      expect(await statusOf(otherUser, foreign)).toBe('running');
    },
    TIMEOUT_MS,
  );
});
