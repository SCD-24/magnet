/*
 * Room agent-to-agent mentions over the envelope, against real Postgres (RLS included): the
 * real send activity, the real agent-message subscriber and the platform-api history route.
 * Needs DATABASE_URL (skipped otherwise). The Policy Guard is a stub.
 */
import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import { DEFAULT_AGENT_MESSAGE_LIMITS } from '@magnet/runtime-contracts';
import type { SendAgentMessageResult } from '@magnet/runtime-contracts';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentMessageItem } from '../../../packages/api-contract/src/agent-messages.js';
import { createSendAgentMessage } from './agent-message.js';
import { createAgentMessageSubscriber } from './agent-message-subscriber.js';
import { createGuardStub, createRegistryAgents } from './agent-message-e2e-harness.js';
import type { GuardStub } from './agent-message-e2e-harness.js';
import {
  agentMessages,
  createE2ePools,
  cursorNames,
  deleteCursors,
  e2eDatabaseUrl,
  eventsByType,
  seedFixtures,
  startPlatformHarness,
  tasksFromEvent,
  tasksOwnedBy,
} from './agent-message-e2e-db-harness.js';
import type {
  AgentFixture,
  E2eFixtures,
  E2ePools,
  PlatformHarness,
} from './agent-message-e2e-db-harness.js';

const DATABASE_URL = e2eDatabaseUrl();
const TIMEOUT_MS = 60_000;
const { maxHops } = DEFAULT_AGENT_MESSAGE_LIMITS;

describe.skipIf(!DATABASE_URL)('room agent mentions over the envelope', () => {
  let pools: E2ePools;
  let fx: E2eFixtures;
  let platform: PlatformHarness;
  let guard: GuardStub;
  let send: ReturnType<typeof createSendAgentMessage>;
  let start: ReturnType<typeof vi.fn>;
  const cursors: string[] = [];

  beforeAll(async () => {
    const url = DATABASE_URL ?? '';
    pools = createE2ePools(url);
    fx = await seedFixtures(pools.admin);
    guard = createGuardStub();
    send = createSendAgentMessage({
      pool: pools.runtime,
      agents: createRegistryAgents(pools.admin, fx.userIds),
      guard,
      newId: ulid,
    });
    start = vi.fn(() => Promise.resolve({}));
    platform = await startPlatformHarness(pools.reader, url, fx);
  }, TIMEOUT_MS);

  afterAll(async () => {
    await deleteCursors(pools.admin, cursors);
    await platform.close();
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

  /** The room's user message and a running task of `agent` woken by it (hop 0, root event). */
  async function seedRoomTask(
    roomId: string,
    agent: AgentFixture,
    opts: { eventId?: string; hop?: number; correlationId?: string } = {},
  ): Promise<{ taskId: string; eventId: string }> {
    const eventId = opts.eventId ?? ulid();
    const taskId = ulid();
    await withUserContext(pools.admin, userId(), async (c) => {
      if (opts.eventId === undefined) {
        await c.query(
          `INSERT INTO event_log.event
             (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
           VALUES ($1, NULL, NULL, 'message.received', $2, now(), $3, 'web-app', 'user')`,
          [eventId, JSON.stringify({ threadId: roomId, text: 'kickoff', mentions: [] }), userId()],
        );
      }
      await c.query(
        `INSERT INTO runtime.task
           (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
            source_event_id, requested_by, hop, correlation_id)
         VALUES ($1, $2, 'room task', 'running', $3, $4, 'normal', 0, $5, 'user', $6, $7)`,
        [
          taskId,
          agent.id,
          `wf-${taskId}`,
          userId(),
          eventId,
          opts.hop ?? 0,
          opts.correlationId ?? eventId,
        ],
      );
    });
    return { taskId, eventId };
  }

  const sendRoom = (
    sender: AgentFixture,
    taskId: string,
    to: string[],
    text = 'ping',
  ): Promise<SendAgentMessageResult> =>
    send({
      userId: userId(),
      taskId,
      senderAgentId: sender.id,
      definitionVersion: '1',
      requestId: ulid(),
      input: { room: true, to, text },
    });

  const deliver = async (): Promise<void> => {
    const cursorName = `${cursorNames(fx.suffix).agentMessages}-room-${ulid()}`;
    cursors.push(cursorName);
    const sub = createAgentMessageSubscriber({
      pool: pools.runtime,
      listenClientFactory: () => Promise.reject(new Error('unused')),
      agents: {
        ...createRegistryAgents(pools.admin, fx.userIds),
      },
      temporal: { workflow: { start } },
      logger: createLogger('e2e', 'silent'),
      cursorName,
    });
    await sub.drain();
  };

  it(
    'A mentions B in room R: one envelope row (room_id = R), one task for B at hop 1',
    async () => {
      const { x, y, z } = fx.u.agents;
      const roomId = await seedRoom([x, y]);
      const { taskId, eventId: kickoff } = await seedRoomTask(roomId, x);
      const sent = await sendRoom(x, taskId, [`@${y.handle}`], 'room hello');
      expect(sent).toMatchObject({ status: 'sent', duplicate: false });

      const rows = (await agentMessages(pools.runtime, userId(), x.id)).filter(
        (r) => r.room_id === roomId,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        ...{ recipient_agent_id: y.id, thread_id: roomId, room_id: roomId, hop: 1 },
        ...{ correlation_id: kickoff, sender_task_id: taskId, text: 'room hello' },
      });
      const event = (await eventsByType(pools.runtime, userId(), 'agent.message')).find(
        (e) => e.id === rows[0]?.event_id,
      );
      expect(event?.payload).toMatchObject({ roomId, threadId: roomId });
      expect(JSON.stringify(event?.payload)).not.toContain('room hello');

      await deliver();
      const tasks = await tasksFromEvent(pools.runtime, userId(), event?.id ?? '');
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({
        ...{ owner_agent_id: y.id, hop: 1, correlation_id: kickoff },
        ...{ requested_by: `agent:${x.id}` },
      });
      expect(start).toHaveBeenCalled();
      // Nobody else was woken.
      expect(await tasksFromEvent(pools.runtime, userId(), event?.id ?? '')).toHaveLength(1);
      expect((await tasksOwnedBy(pools.runtime, userId(), z.id)).length).toBe(0);

      // The room message shows in the room thread's history as an agent_message item.
      const page = await platform.getThreadEvents('u', roomId);
      const items = page.events.filter((e) => e.type === 'agent_message');
      expect(items).toHaveLength(1);
      expect(AgentMessageItem.parse(items[0])).toMatchObject({
        ...{ thread_id: roomId, room_id: roomId, hop: 1, text: 'room hello' },
        ...{ sender_agent_id: x.id, recipient_agent_id: y.id },
      });
    },
    TIMEOUT_MS,
  );

  it(
    'A to a non-member C is refused as not_a_member and nothing is written',
    async () => {
      const { x, y, z } = fx.u.agents;
      const roomId = await seedRoom([x, y]);
      const { taskId } = await seedRoomTask(roomId, x);
      const before = (await agentMessages(pools.runtime, userId())).length;

      const res = await sendRoom(x, taskId, [z.handle]);
      expect(res).toMatchObject({ status: 'rejected' });
      expect(res.status === 'rejected' ? res.error : '').toContain('not_a_member');
      // One member and one non-member: all or none.
      const mixed = await sendRoom(x, taskId, [y.handle, z.handle]);
      expect(mixed.status === 'rejected' ? mixed.error : '').toContain('not_a_member');
      expect((await agentMessages(pools.runtime, userId())).length).toBe(before);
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
    'a send outside a room task is rejected',
    async () => {
      const { x, y } = fx.u.agents;
      const direct = ulid();
      const eventId = ulid();
      await withUserContext(pools.admin, userId(), (c) =>
        c.query(
          `INSERT INTO event_log.event
             (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
           VALUES ($1, NULL, NULL, 'message.received', $2, now(), $3, 'web-app', 'user')`,
          [eventId, JSON.stringify({ threadId: direct, text: 'dm', mentions: [] }), userId()],
        ),
      );
      const { taskId } = await seedRoomTask(direct, x, { eventId });
      const res = await sendRoom(x, taskId, [y.handle]);
      expect(res.status === 'rejected' ? res.error : '').toContain('not running in a room');
    },
    TIMEOUT_MS,
  );

  it(
    'a room send counts once per recipient toward the fan-out cap (all or none)',
    async () => {
      const { x, y, z } = fx.u.agents;
      const roomId = await seedRoom([x, y, z]);
      const { taskId } = await seedRoomTask(roomId, x);
      const cap = DEFAULT_AGENT_MESSAGE_LIMITS.maxFanOutPerTask;
      // Two recipients per send: two sends use four of five slots; the third does not fit.
      expect(await sendRoom(x, taskId, [y.handle, z.handle])).toMatchObject({ status: 'sent' });
      expect(await sendRoom(x, taskId, [y.handle, z.handle])).toMatchObject({ status: 'sent' });
      const over = await sendRoom(x, taskId, [y.handle, z.handle]);
      expect(over.status === 'rejected' ? over.error : '').toContain('fanout_limit');
      const rows = (await agentMessages(pools.runtime, userId(), x.id)).filter(
        (r) => r.sender_task_id === taskId,
      );
      expect(rows).toHaveLength(2 * 2);
      expect(rows.length).toBeLessThanOrEqual(cap);
      expect(new Set(rows.map((r) => r.idempotency_key)).size).toBe(rows.length);
      // A single recipient still fits the one remaining slot.
      expect(await sendRoom(x, taskId, [y.handle])).toMatchObject({ status: 'sent' });
    },
    TIMEOUT_MS,
  );

  it(
    'an A-B-A ping-pong stops at the hop limit with agent.message.dropped',
    async () => {
      const { x, y } = fx.u.agents;
      const roomId = await seedRoom([x, y]);
      const first = await seedRoomTask(roomId, x);
      const kickoff = first.eventId;
      let sender = x;
      let receiver = y;
      let taskId = first.taskId;
      let hop = 0;
      let last: SendAgentMessageResult = { status: 'rejected', error: 'unset' };
      let sentCount = 0;
      for (let i = 0; i <= maxHops + 1; i += 1) {
        last = await sendRoom(sender, taskId, [receiver.handle]);
        if (last.status !== 'sent') break;
        sentCount += 1;
        hop += 1;
        await deliver();
        const woken = (await tasksOwnedBy(pools.runtime, userId(), receiver.id)).find(
          (t) => t.hop === hop && t.correlation_id === kickoff,
        );
        expect(woken).toBeDefined();
        // The woken task replies to the sender: swap roles, continuing the lineage.
        taskId = woken?.id ?? '';
        [sender, receiver] = [receiver, sender];
      }
      expect(sentCount).toBe(maxHops);
      expect(last.status).toBe('rejected');
      expect(last.status === 'rejected' ? last.error : '').toContain('hop_limit');
      const dropped = (await eventsByType(pools.runtime, userId(), 'agent.message.dropped')).filter(
        (e) => e.task_id === taskId,
      );
      expect(dropped).toHaveLength(1);
      expect(dropped[0]?.payload).toMatchObject({
        ...{ reason: 'hop_limit', stage: 'send', hop: maxHops + 1, limit: maxHops },
        ...{ correlationId: kickoff },
      });
    },
    TIMEOUT_MS,
  );

  it(
    'an unaddressed reply wakes no one',
    async () => {
      const { x, y } = fx.u.agents;
      const roomId = await seedRoom([x, y]);
      const { eventId } = await seedRoomTask(roomId, x);
      // The sender task answers in the room as plain output (no send_agent_message): no
      // envelope row and no agent.message event exist, so the delivery subscriber has nothing.
      const before = (await tasksOwnedBy(pools.runtime, userId(), y.id)).length;
      await deliver();
      expect((await tasksOwnedBy(pools.runtime, userId(), y.id)).length).toBe(before);
      const messages = await agentMessages(pools.runtime, userId(), x.id);
      expect(messages.filter((m) => m.correlation_id === eventId)).toEqual([]);
    },
    TIMEOUT_MS,
  );
});
