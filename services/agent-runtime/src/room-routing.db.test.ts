import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { monotonicFactory, ulid } from 'ulid';
import { createSubscriber } from './subscriber.js';
import { scopeAgentsToTenant, scopePoolToTenant } from './tenant-agents-harness.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const MEMBER_COUNT = 5;
const WAKE_CAP = 3;

describe.skipIf(!DATABASE_URL)('room turn-taking against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const roomId = ulid();
  const eventId = ulid();
  const newAgentId = monotonicFactory();
  const agentIds = Array.from({ length: MEMBER_COUNT }, () => newAgentId());
  const outsiderId = ulid();
  const cursorName = `test-room-${ulid()}`;

  beforeAll(async () => {
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `room-${userId}`,
      ]);
      for (const id of [...agentIds, outsiderId]) {
        await c.query(
          `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
          [id, userId],
        );
      }
      await c.query('INSERT INTO runtime.room (id, user_id, title) VALUES ($1, $2, $3)', [
        roomId,
        userId,
        'Team',
      ]);
      for (const id of agentIds) {
        await c.query(
          "INSERT INTO runtime.room_member (room_id, user_id, agent_id, wake) VALUES ($1, $2, $3, 'all')",
          [roomId, userId, id],
        );
      }
      // Only the outsider is named: no member is, so the members that wake on all messages wake.
      const mentions = ['outsider'];
      const payload = JSON.stringify({ threadId: roomId, text: 'hello room', mentions });
      await c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, NULL, 'message.received', $2, now(), $3, 'web-app', 'user')`,
        [eventId, payload, userId],
      );
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await admin.query('DELETE FROM runtime.subscription_cursor WHERE name = $1', [cursorName]);
    await runtime.end();
    await admin.end();
  });

  it(
    'wakes at most the cap, one correlation id, and records capped and ignored events',
    async () => {
      const byHandle = new Map<string, string>([
        ...agentIds.map((id, i): [string, string] => [`m${String(i)}`, id]),
        ['outsider', outsiderId],
      ]);
      const sub = createSubscriber({
        pool: scopePoolToTenant(runtime, userId),
        listenClientFactory: () => Promise.reject(new Error('unused')),
        // Only this tenant's agents exist: foreign events of a fresh cursor are skipped (#192).
        agents: scopeAgentsToTenant(userId, {
          getAgent: vi.fn().mockResolvedValue({ id: agentIds[0], definitionVersion: '1' }),
          resolveHandle: vi.fn((r: { handle: string }) =>
            Promise.resolve({ id: byHandle.get(r.handle) ?? outsiderId }),
          ),
          getDefaultAgent: vi.fn().mockResolvedValue({ id: agentIds[0] }),
        }),
        temporal: { workflow: { start: vi.fn().mockResolvedValue({}) } },
        logger: createLogger('test', 'silent'),
        cursorName,
        roomMaxWakes: WAKE_CAP,
      });
      await sub.drain();
      await admin.query('DELETE FROM runtime.subscription_cursor WHERE name = $1', [cursorName]);
      await sub.drain();

      const { tasks, events } = await withUserContext(runtime, userId, async (c) => {
        const t = await c.query<{ owner_agent_id: string; correlation_id: string }>(
          'SELECT owner_agent_id, correlation_id FROM runtime.task WHERE source_event_id = $1 ORDER BY owner_agent_id',
          [eventId],
        );
        // runtime_service reads other tenants' events of the 8 runtime_subscriber_read types; scope.
        const e = await c.query<{ type: string; payload: Record<string, unknown> }>(
          `SELECT type, payload FROM event_log.event
           WHERE user_id = $1 AND type LIKE 'room.%' ORDER BY type`,
          [userId],
        );
        return { tasks: t.rows, events: e.rows };
      });
      expect(tasks).toHaveLength(WAKE_CAP);
      expect(tasks.map((t) => t.owner_agent_id).sort()).toEqual(
        [...agentIds].slice(0, WAKE_CAP).sort(),
      );
      expect(new Set(tasks.map((t) => t.correlation_id))).toEqual(new Set([eventId]));
      // Reprocessing the event wrote each room.* event once.
      expect(events.map((e) => e.type)).toEqual(['room.mention_ignored', 'room.wake_capped']);
      expect(events[1]?.payload).toMatchObject({
        roomId,
        eventId,
        droppedAgentIds: agentIds.slice(WAKE_CAP),
      });
      expect(events[0]?.payload).toMatchObject({ handle: 'outsider', agentId: outsiderId });
    },
    TIMEOUT_MS,
  );
});
