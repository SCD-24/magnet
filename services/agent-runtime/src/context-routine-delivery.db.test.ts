import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { createRuntimeActivities } from './activities.js';
import { routineDelivery } from './context-routine-delivery.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const INSERT_ROUTINE = `INSERT INTO scheduling.routine
  (id, user_id, agent_id, name, kind, cron, prompt, delivery, delivery_room_id)
  VALUES ($1, $2, $3, 'Digest', 'schedule', '0 9 * * *', 'p', $4, $5)`;
const INSERT_EVENT = `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, 'message.received', $2, now(), $3, 'test', 'user')`;
const INSERT_TASK = `INSERT INTO runtime.task
  (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth, source_event_id, routine_id, definition_version)
  VALUES ($1, $2, 'g', 'queued', $5, $3, 'normal', 0, $1, $4, 3)`;

/** Where a routine run delivers, resolved as runtime_service under row-level security. */
describe.skipIf(!DATABASE_URL)('routine delivery at task start (postgres)', () => {
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const userId = ulid();
  const agentId = ulid();
  const otherAgentId = ulid();
  const ids = { userId, agentId };
  const fresh = ulid();
  const deps = { pool: runtime, newId: () => fresh };

  const asUser = (sql: string, params: unknown[] = []): Promise<pg.QueryResult> =>
    withUserContext(admin, userId, (c) => c.query(sql, params));

  beforeAll(async () => {
    await asUser('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
      userId,
      `rd-${userId}`,
    ]);
    const sql = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
    await asUser(sql, [agentId, userId]);
    await asUser(sql, [otherAgentId, userId]);
  }, TIMEOUT_MS);

  const routine = async (delivery: string, roomId: string | null = null): Promise<string> => {
    const id = ulid();
    await asUser(INSERT_ROUTINE, [id, userId, agentId, delivery, roomId]);
    return id;
  };
  const room = async (member: boolean): Promise<string> => {
    const id = ulid();
    await asUser(`INSERT INTO runtime.room (id, user_id, title) VALUES ($1, $2, 'R')`, [
      ...[id, userId],
    ]);
    const sql = 'INSERT INTO runtime.room_member (room_id, user_id, agent_id) VALUES ($1, $2, $3)';
    await asUser(sql, [id, userId, otherAgentId]);
    if (member) await asUser(sql, [id, userId, agentId]);
    return id;
  };

  afterAll(async () => {
    await asUser('DELETE FROM runtime.task WHERE user_id = $1', [userId]);
    await asUser('DELETE FROM runtime.room WHERE user_id = $1', [userId]);
    await asUser('DELETE FROM scheduling.routine WHERE user_id = $1', [userId]);
    await asUser('DELETE FROM registry.agent WHERE owner_id = $1', [userId]);
    await asUser('DELETE FROM registry."user" WHERE id = $1', [userId]);
    await admin.end();
    await runtime.end();
  });

  it(
    'chat delivery with no 1:1 thread yet opens a new thread',
    async () => {
      const routineId = await routine('chat');
      const out = await routineDelivery(deps, ids, routineId);
      expect(out.routineDelivery).toEqual({
        ...{ kind: 'chat', threadId: fresh, routineId, routineName: 'Digest' },
      });
    },
    TIMEOUT_MS,
  );

  it(
    "a routine task's context names the user's latest 1:1 thread with the agent",
    async () => {
      const routineId = await routine('chat');
      const threadId = ulid();
      const payload = JSON.stringify({
        threadId,
        text: 'hi',
        mentions: [],
        targetAgentId: agentId,
      });
      await asUser(INSERT_EVENT, [ulid(), payload, userId]);
      const taskId = ulid();
      await withUserContext(runtime, userId, (c) =>
        c.query(INSERT_TASK, [taskId, agentId, userId, routineId, `task-${taskId}`]),
      );
      const memory = { buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [] }) };
      const agents = {
        getAgent: vi.fn().mockResolvedValue({ instructions: 'i', modelClass: 't' }),
      };
      const acts = createRuntimeActivities({ pool: runtime, memory, agents });
      const out = await acts.buildContext({ ...ids, threadId: ulid(), taskId });
      expect(out.context.routineDelivery).toEqual({
        ...{ kind: 'chat', threadId, routineId, routineName: 'Digest' },
      });
    },
    TIMEOUT_MS,
  );

  it(
    'room delivery names the room while the agent is a member, and is absent once it is not or the room is archived',
    async () => {
      const joined = await room(true);
      const out = await routineDelivery(deps, ids, await routine('room', joined));
      expect(out.routineDelivery).toMatchObject({ kind: 'room', threadId: joined, roomId: joined });
      const left = await room(false);
      expect(await routineDelivery(deps, ids, await routine('room', left))).toEqual({});
      const archived = await room(true);
      await asUser('UPDATE runtime.room SET archived_at = now() WHERE id = $1', [archived]);
      expect(await routineDelivery(deps, ids, await routine('room', archived))).toEqual({});
    },
    TIMEOUT_MS,
  );

  it(
    'runs-only delivery and a deleted routine carry no delivery',
    async () => {
      expect(await routineDelivery(deps, ids, await routine('runs'))).toEqual({});
      expect(await routineDelivery(deps, ids, ulid())).toEqual({});
    },
    TIMEOUT_MS,
  );
});
