import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { wrapUpActivities } from './delegation-wrap-up.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;

/**
 * #884 B2a: requestWrapUp sets runtime.task.wrap_up_requested_at once, on an unfinished direct
 * child of the asking task, as runtime_service under row-level security.
 */
describe.skipIf(!DATABASE_URL)('requestWrapUp against postgres (0301)', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const worker = new pg.Pool({ connectionString: DATABASE_URL });
  worker.on('connect', (c) => void c.query('SET ROLE agent_worker_writer'));
  const [userId, otherUserId, agentId] = [ulid(), ulid(), ulid()];
  const { requestWrapUp } = wrapUpActivities({ pool: runtime });

  beforeAll(async () => {
    for (const id of [userId, otherUserId]) {
      await withUserContext(admin, id, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [id, `wu-${id}`]),
      );
    }
    await withUserContext(admin, userId, (c) =>
      c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        agentId,
        userId,
      ]),
    );
  }, TIMEOUT_MS);

  afterAll(async () => {
    await worker.end();
    await runtime.end();
    await admin.end();
  });

  const seedTask = (owner: string, status: string, parent: string | null): Promise<string> => {
    const id = ulid();
    return withUserContext(admin, owner, async (c) => {
      await c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, goal, status, workflow_id, user_id, mode,
           delegation_depth, source_event_id, requested_by, hop, parent_task_id)
         VALUES ($1, $2, 'g', $3, $4, $5, 'normal', 0, $6, 'user', 0, $7)`,
        [id, agentId, status, `wf-${id}`, owner, ulid(), parent],
      );
      return id;
    });
  };

  const flagOf = (owner: string, id: string) =>
    withUserContext(admin, owner, async (c) => {
      const r = await c.query<{ wrap_up_requested_at: Date | null }>(
        'SELECT wrap_up_requested_at FROM runtime.task WHERE id = $1',
        [id],
      );
      return r.rows[0]?.wrap_up_requested_at;
    });

  it(
    'sets the flag on a running direct child, once: the first time stays',
    async () => {
      const parent = await seedTask(userId, 'awaiting_delegations', null);
      const child = await seedTask(userId, 'running', parent);
      expect(await flagOf(userId, child)).toBeNull();
      expect(await requestWrapUp({ userId, parentTaskId: parent, childTaskId: child })).toEqual({
        requested: true,
      });
      const first = await flagOf(userId, child);
      expect(first).toBeInstanceOf(Date);
      expect(await requestWrapUp({ userId, parentTaskId: parent, childTaskId: child })).toEqual({
        requested: false,
      });
      expect(await flagOf(userId, child)).toEqual(first);
      expect(await flagOf(userId, parent)).toBeNull();
    },
    TIMEOUT_MS,
  );

  it.each(['done', 'failed', 'cancelled'])(
    'does not flag a child that is already %s',
    async (status) => {
      const parent = await seedTask(userId, 'awaiting_delegations', null);
      const child = await seedTask(userId, status, parent);
      expect(await requestWrapUp({ userId, parentTaskId: parent, childTaskId: child })).toEqual({
        requested: false,
      });
      expect(await flagOf(userId, child)).toBeNull();
    },
    TIMEOUT_MS,
  );

  it(
    "does not flag a task that is not the caller's child, nor the parent itself",
    async () => {
      const parent = await seedTask(userId, 'awaiting_delegations', null);
      const stranger = await seedTask(userId, 'running', null);
      const grandchild = await seedTask(
        userId,
        'running',
        await seedTask(userId, 'running', parent),
      );
      for (const target of [stranger, grandchild, parent]) {
        expect(await requestWrapUp({ userId, parentTaskId: parent, childTaskId: target })).toEqual({
          requested: false,
        });
        expect(await flagOf(userId, target)).toBeNull();
      }
    },
    TIMEOUT_MS,
  );

  it(
    "cannot reach another user's task",
    async () => {
      const parent = await seedTask(otherUserId, 'awaiting_delegations', null);
      const child = await seedTask(otherUserId, 'running', parent);
      expect(await requestWrapUp({ userId, parentTaskId: parent, childTaskId: child })).toEqual({
        requested: false,
      });
      expect(await flagOf(otherUserId, child)).toBeNull();
    },
    TIMEOUT_MS,
  );

  it(
    'lets the worker role read the flag of its own user only, and never write it',
    async () => {
      const parent = await seedTask(userId, 'awaiting_delegations', null);
      const child = await seedTask(userId, 'running', parent);
      await requestWrapUp({ userId, parentTaskId: parent, childTaskId: child });
      const read = (owner: string, id: string) =>
        withUserContext(worker, owner, async (c) => {
          const r = await c.query('SELECT wrap_up_requested_at FROM runtime.task WHERE id = $1', [
            id,
          ]);
          return r.rows;
        });
      expect(await read(userId, child)).toHaveLength(1);
      expect(await read(otherUserId, child)).toHaveLength(0);
      await expect(
        withUserContext(worker, userId, (c) =>
          c.query('UPDATE runtime.task SET wrap_up_requested_at = NULL WHERE id = $1', [child]),
        ),
      ).rejects.toThrow(/permission denied/);
    },
    TIMEOUT_MS,
  );
});
