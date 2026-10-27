/*
 * Rooms drop send_agent_message (#397), against real Postgres (RLS included): the real send
 * activity refuses a send from a room task and writes nothing, a 1:1 send still works. Needs
 * DATABASE_URL (skipped otherwise). The Policy Guard is a stub.
 */
import { withUserContext } from '@magnet/db';
import type { SendAgentMessageResult } from '@magnet/runtime-contracts';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSendAgentMessage } from '../../../../services/agent-runtime/src/agent-message.js';
import {
  createGuardStub,
  createRegistryAgents,
} from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import type { GuardStub } from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import {
  agentMessages,
  createE2ePools,
  e2eDatabaseUrl,
  eventsByType,
  seedFixtures,
  tasksOwnedBy,
} from './agent-message-e2e-db-harness.js';
import type { AgentFixture, E2eFixtures, E2ePools } from './agent-message-e2e-db-harness.js';

const DATABASE_URL = e2eDatabaseUrl();
const TIMEOUT_MS = 60_000;
const REFUSAL =
  'send_agent_message is not available in rooms; hand off by @mentioning a room member in your reply';

describe.skipIf(!DATABASE_URL)('send_agent_message in rooms', () => {
  let pools: E2ePools;
  let fx: E2eFixtures;
  let guard: GuardStub;
  let send: ReturnType<typeof createSendAgentMessage>;

  beforeAll(async () => {
    pools = createE2ePools(DATABASE_URL ?? '');
    fx = await seedFixtures(pools.admin);
    guard = createGuardStub();
    send = createSendAgentMessage({
      pool: pools.runtime,
      agents: createRegistryAgents(pools.admin, fx.userIds),
      guard,
      newId: ulid,
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await pools.close();
  });

  const userId = (): string => fx.u.id;

  /** A room of U's with the given members. */
  async function seedRoom(members: AgentFixture[]): Promise<string> {
    const roomId = ulid();
    await withUserContext(pools.admin, userId(), async (c) => {
      await c.query('INSERT INTO runtime.room (id, user_id, title) VALUES ($1, $2, $3)', [
        roomId,
        userId(),
        'Team',
      ]);
      for (const m of members) {
        await c.query(
          'INSERT INTO runtime.room_member (room_id, user_id, agent_id) VALUES ($1, $2, $3)',
          [roomId, userId(), m.id],
        );
      }
    });
    return roomId;
  }

  /** A user message in `threadId` and a running task of `agent` woken by it (hop 0). */
  async function seedTask(threadId: string, agent: AgentFixture): Promise<string> {
    const eventId = ulid();
    const taskId = ulid();
    await withUserContext(pools.admin, userId(), async (c) => {
      await c.query(
        `INSERT INTO event_log.event
           (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, NULL, 'message.received', $2, now(), $3, 'web-app', 'user')`,
        [eventId, JSON.stringify({ threadId, text: 'kickoff', mentions: [] }), userId()],
      );
      await c.query(
        `INSERT INTO runtime.task
           (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
            source_event_id, requested_by, hop, correlation_id)
         VALUES ($1, $2, 'task', 'running', $3, $4, 'normal', 0, $5, 'user', 0, $5)`,
        [taskId, agent.id, `wf-${taskId}`, userId(), eventId],
      );
    });
    return taskId;
  }

  const sendFrom = (
    sender: AgentFixture,
    taskId: string,
    input: object,
  ): Promise<SendAgentMessageResult> =>
    send({
      userId: userId(),
      taskId,
      senderAgentId: sender.id,
      definitionVersion: '1',
      requestId: ulid(),
      input,
    });

  it(
    'refuses a send from a room task (direct or room: true): no row, no event, nobody woken',
    async () => {
      const { x, y } = fx.u.agents;
      const roomId = await seedRoom([x, y]);
      const taskId = await seedTask(roomId, x);
      const before = (await agentMessages(pools.runtime, userId())).length;
      const events = (await eventsByType(pools.runtime, userId(), 'agent.message')).length;
      const woken = (await tasksOwnedBy(pools.runtime, userId(), y.id)).length;
      guard.reset();

      expect(await sendFrom(x, taskId, { recipient: `@${y.handle}`, text: 'ping' })).toEqual({
        status: 'rejected',
        error: REFUSAL,
      });
      expect(await sendFrom(x, taskId, { room: true, to: [y.handle], text: 'ping' })).toEqual({
        status: 'rejected',
        error: 'invalid send_agent_message input',
      });
      expect(guard.callCount).toBe(0);
      expect((await agentMessages(pools.runtime, userId())).length).toBe(before);
      expect((await eventsByType(pools.runtime, userId(), 'agent.message')).length).toBe(events);
      expect((await tasksOwnedBy(pools.runtime, userId(), y.id)).length).toBe(woken);
    },
    TIMEOUT_MS,
  );

  it(
    'the database itself refuses a room row whose recipient is not a member (RLS WITH CHECK)',
    async () => {
      const { x, y, z } = fx.u.agents;
      const roomId = await seedRoom([x, y]);
      const insert = (recipient: AgentFixture) =>
        withUserContext(pools.runtime, userId(), (c) =>
          c.query(
            `INSERT INTO runtime.agent_message
               (id, user_id, sender_agent_id, recipient_agent_id, thread_id, correlation_id,
                idempotency_key, hop, sender_task_id, text, priority, event_id, room_id)
             VALUES ($1, $2, $3, $4, $5, $1, $6, 0, $7, 't', 'normal', $8, $5)`,
            [ulid(), userId(), x.id, recipient.id, roomId, ulid(), ulid(), ulid()],
          ),
        );
      await expect(insert(z)).rejects.toMatchObject({ code: '42501' });
      await expect(insert(y)).resolves.toBeDefined();
    },
    TIMEOUT_MS,
  );

  it(
    'a send from a 1:1 task still writes its message',
    async () => {
      const { x, y } = fx.u.agents;
      const taskId = await seedTask(ulid(), x);
      const res = await sendFrom(x, taskId, { recipient: `@${y.handle}`, text: 'dm' });
      expect(res).toMatchObject({ status: 'sent', duplicate: false });
      const rows = (await agentMessages(pools.runtime, userId(), x.id)).filter(
        (r) => r.sender_task_id === taskId,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ recipient_agent_id: y.id, room_id: null });
    },
    TIMEOUT_MS,
  );
});
