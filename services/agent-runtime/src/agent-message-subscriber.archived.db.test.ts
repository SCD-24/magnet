import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { createAgentMessageSubscriber } from './agent-message-subscriber.js';
import { activeAgent, scopeAgentsToTenant, scopePoolToTenant } from './tenant-agents-harness.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;

/**
 * #1214: direct agent messages into an archived 1:1 thread start no task. The archive is read as
 * runtime_service under row-level security, as in production (the unit tests use a fake pool).
 */
describe.skipIf(!DATABASE_URL)('agent-message delivery and an archived thread (postgres)', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const otherUserId = ulid();
  const senderId = ulid();
  const recipientId = ulid();
  const suffix = ulid();
  const cursors: string[] = [];

  beforeAll(async () => {
    for (const [id, name] of [
      [userId, 'ama'],
      [otherUserId, 'amb'],
    ] as const) {
      await withUserContext(admin, id, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          id,
          `${name}-${id}`,
        ]),
      );
    }
    await withUserContext(admin, userId, async (c) => {
      for (const id of [senderId, recipientId]) {
        await c.query(
          `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
          [id, userId],
        );
      }
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    for (const name of cursors) {
      await admin.query('DELETE FROM runtime.subscription_cursor WHERE name = $1', [name]);
    }
    await runtime.end();
    await admin.end();
  });

  const archive = (owner: string, thread: string): Promise<unknown> =>
    withUserContext(admin, owner, (c) =>
      c.query(
        'INSERT INTO runtime.thread_state (thread_id, user_id, archived_at) VALUES ($1, $2, now())',
        [thread, owner],
      ),
    );

  /** One direct message into `thread`, written as runtime_service; returns its event id. */
  const seedMessage = (thread: string): Promise<string> => {
    const messageId = ulid();
    const eventId = ulid();
    const key = `k-${messageId}`;
    return withUserContext(runtime, userId, async (c) => {
      await c.query(
        `INSERT INTO runtime.agent_message
           (id, user_id, sender_agent_id, recipient_agent_id, thread_id, correlation_id,
            idempotency_key, hop, sender_task_id, text, event_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, 'hello', $9)`,
        [messageId, userId, senderId, recipientId, thread, ulid(), key, ulid(), eventId],
      );
      const payload = JSON.stringify({
        ...{ userId, senderAgentId: senderId, recipientAgentId: recipientId, threadId: thread },
        ...{ correlationId: ulid(), idempotencyKey: key, hop: 1, senderTaskId: ulid() },
        ...{ priority: 'normal', messageId },
      });
      await c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, NULL, 'agent.message', $2, now(), $3, $4, 'untrusted')`,
        [eventId, payload, userId, `agent:${senderId}`],
      );
      return eventId;
    });
  };

  /** Drain a fresh subscriber scoped to this tenant; returns how many tasks it started. */
  const drain = async (name: string): Promise<number> => {
    const cursorName = `${name}-${suffix}`;
    cursors.push(cursorName);
    const start = vi.fn(() => Promise.resolve({}));
    await createAgentMessageSubscriber({
      pool: scopePoolToTenant(runtime, userId),
      listenClientFactory: () => Promise.reject(new Error('unused')),
      agents: scopeAgentsToTenant(userId, {
        getAgent: vi.fn(activeAgent),
        resolveHandle: vi.fn(),
        getDefaultAgent: vi.fn(),
      }),
      temporal: { workflow: { start } },
      logger: createLogger('test', 'silent'),
      cursorName,
    }).drain();
    return start.mock.calls.length;
  };

  const tasksOf = (eventId: string): Promise<number> =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query('SELECT 1 FROM runtime.task WHERE source_event_id = $1', [eventId]);
      return r.rowCount ?? 0;
    });

  it(
    'starts no task for a message into an archived thread',
    async () => {
      const thread = ulid();
      await archive(userId, thread);
      const eventId = await seedMessage(thread);
      await drain('archived');
      expect(await tasksOf(eventId)).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    "ignores another tenant's archived state row for the same thread id and delivers",
    async () => {
      const thread = ulid();
      await archive(otherUserId, thread);
      const eventId = await seedMessage(thread);
      await drain('other-tenant');
      expect(await tasksOf(eventId)).toBe(1);
    },
    TIMEOUT_MS,
  );
});
