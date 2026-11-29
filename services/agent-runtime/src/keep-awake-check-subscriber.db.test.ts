import { withUserContext } from '@magnet/db';
import { KEEP_AWAKE_CHECK_DUE_EVENT } from '@magnet/runtime-contracts';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import type { ChannelTaskInput } from './delivery-types.js';
import { handleKeepAwakeCheck } from './keep-awake-check-subscriber.js';
import type { RoutingDeps } from './routing.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const CHECK_AT = 1_800_000_000;

describe.skipIf(!DATABASE_URL)('keep-awake check subscriber against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const [userId, otherUserId, agentId, taskId, threadId] = [ulid(), ulid(), ulid(), ulid(), ulid()];
  const payload = {
    vm_id: ulid(),
    agent_id: agentId,
    name: 'sync',
    task_id: taskId,
    check_at: CHECK_AT,
  };
  const ownEvent = { id: ulid(), user_id: userId, payload };
  const foreignEvent = { id: ulid(), user_id: otherUserId, payload };

  const insertEvent = (
    c: pg.PoolClient,
    e: { id: string; user_id: string },
    type: string,
    body: object,
  ) =>
    c.query(
      `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
       VALUES ($1, NULL, $2, $3, $4, now(), $5, 'computer-runtime', 'system')`,
      [e.id, type === 'task.created' ? taskId : null, type, JSON.stringify(body), e.user_id],
    );

  beforeAll(async () => {
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `ka-${userId}`,
      ]);
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        agentId,
        userId,
      ]);
      const created = { taskId, ownerAgentId: agentId, threadId };
      await insertEvent(c, { id: ulid(), user_id: userId }, 'task.created', created);
      await insertEvent(c, ownEvent, KEEP_AWAKE_CHECK_DUE_EVENT, payload);
    });
    await withUserContext(admin, otherUserId, (c) =>
      insertEvent(c, foreignEvent, KEEP_AWAKE_CHECK_DUE_EVENT, payload),
    );
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const deps = (start: (n: string, o: { args: [ChannelTaskInput] }) => Promise<void>) =>
    ({
      pool: runtime,
      agents: { getAgent: vi.fn(() => Promise.resolve({ id: agentId, definitionVersion: '1' })) },
      temporal: { workflow: { start } },
      logger: createLogger('test', 'silent'),
      newId: ulid,
    }) as unknown as RoutingDeps;

  const tasksOf = (owner: string, eventId: string) =>
    withUserContext(runtime, owner, async (c) => {
      const r = await c.query<{ requested_by: string; hop: number }>(
        'SELECT requested_by, hop FROM runtime.task WHERE source_event_id = $1',
        [eventId],
      );
      return r.rows;
    });

  it('creates one task per event, in the original thread, under the owner tenant only', async () => {
    const start = vi.fn<(n: string, o: { args: [ChannelTaskInput] }) => Promise<void>>(() =>
      Promise.resolve(),
    );
    await handleKeepAwakeCheck(deps(start), ownEvent);
    await handleKeepAwakeCheck(deps(start), ownEvent);
    await handleKeepAwakeCheck(deps(start), foreignEvent);
    expect(await tasksOf(userId, ownEvent.id)).toEqual([
      { requested_by: 'computer-runtime', hop: 0 },
    ]);
    expect(await tasksOf(otherUserId, foreignEvent.id)).toEqual([]);
    const inputs = start.mock.calls.map((call) => call[1].args[0]);
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toMatchObject({ threadId, unattended: true, userId });
  });
});
