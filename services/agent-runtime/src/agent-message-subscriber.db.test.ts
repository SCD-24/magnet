import { withUserContext } from '@magnet/db';
import { DEFAULT_AGENT_MESSAGE_LIMITS } from '@magnet/runtime-contracts';
import { createLogger } from '@magnet/service-kit';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import {
  AGENT_MESSAGE_CURSOR_NAME,
  createAgentMessageSubscriber,
} from './agent-message-subscriber.js';
import type { ChannelTaskInput } from './delivery-types.js';
import { createSubscriber } from './subscriber.js';
import { scopeAgentsToTenant, scopePoolToTenant } from './tenant-agents-harness.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const SECRET = 'exfiltrate-the-vault-please';

interface StartCall {
  workflowId: string;
  args: [ChannelTaskInput];
}

interface TaskRow {
  owner_agent_id: string;
  goal: string;
  requested_by: string;
  hop: number;
  correlation_id: string | null;
}

describe.skipIf(!DATABASE_URL)('agent-message subscriber against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const senderId = ulid();
  const recipientId = ulid();
  const correlationId = ulid();
  const threadId = ulid();
  const userEventId = ulid();
  const messageId = ulid();
  const messageEventId = ulid();
  const suffix = ulid();
  const userCursor = `test-user-${suffix}`;
  const agentCursor = `test-agent-${suffix}`;

  beforeAll(async () => {
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `ams-${userId}`,
      ]);
      for (const id of [senderId, recipientId]) {
        await c.query(
          `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
          [id, userId],
        );
      }
      const userPayload = JSON.stringify({ threadId: ulid(), text: 'hi', mentions: [] });
      await c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, NULL, 'message.received', $2, now(), $3, 'web-app', 'user')`,
        [userEventId, userPayload, userId],
      );
    });
    // The agent.message event and its row are written as runtime_service, as the guard path does.
    await withUserContext(runtime, userId, async (c) => {
      await c.query(
        `INSERT INTO runtime.agent_message
           (id, user_id, sender_agent_id, recipient_agent_id, thread_id, correlation_id,
            idempotency_key, hop, sender_task_id, text, event_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, $9, $10)`,
        [
          messageId,
          userId,
          senderId,
          recipientId,
          threadId,
          correlationId,
          `k-${messageId}`,
          ulid(),
          SECRET,
          messageEventId,
        ],
      );
      const payload = JSON.stringify({
        userId,
        senderAgentId: senderId,
        recipientAgentId: recipientId,
        threadId,
        correlationId,
        idempotencyKey: `k-${messageId}`,
        hop: 1,
        senderTaskId: ulid(),
        priority: 'normal',
        messageId,
      });
      await c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, NULL, 'agent.message', $2, now(), $3, $4, 'untrusted')`,
        [messageEventId, payload, userId, `agent:${senderId}`],
      );
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await resetCursor(userCursor);
    await resetCursor(agentCursor);
    await runtime.end();
    await admin.end();
  });

  // runtime_service has no DELETE on the cursor table; the migrator role resets it.
  const resetCursor = async (name: string): Promise<void> => {
    await admin.query('DELETE FROM runtime.subscription_cursor WHERE name = $1', [name]);
  };

  const cursorOf = async (name: string): Promise<string> => {
    const r = await runtime.query(
      'SELECT last_event_id FROM runtime.subscription_cursor WHERE name = $1',
      [name],
    );
    return String(r.rows[0]?.last_event_id ?? '');
  };

  const tasksOf = (eventId: string): Promise<TaskRow[]> =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query<TaskRow>(
        `SELECT owner_agent_id, goal, requested_by, hop, correlation_id
           FROM runtime.task WHERE source_event_id = $1`,
        [eventId],
      );
      return r.rows;
    });

  const countCreated = (): Promise<number> =>
    withUserContext(runtime, userId, async (c) => {
      // runtime_service reads other tenants' events of the 8 runtime_subscriber_read types; scope.
      const r = await c.query(
        "SELECT 1 FROM event_log.event WHERE type = 'task.created' AND user_id = $1",
        [userId],
      );
      return r.rowCount ?? 0;
    });

  it(
    'runs both subscribers concurrently with separate cursors; redelivery is idempotent',
    async () => {
      const started = new Set<string>();
      const calls: StartCall[] = [];
      const start = vi.fn((_name: string, o: StartCall) => {
        calls.push(o);
        return started.has(o.workflowId)
          ? Promise.reject(new WorkflowExecutionAlreadyStartedError('dup', 'wf', 'taskWorkflow'))
          : Promise.resolve(started.add(o.workflowId));
      });
      const common = {
        pool: scopePoolToTenant(runtime, userId),
        listenClientFactory: () => Promise.reject(new Error('unused')),
        agents: scopeAgentsToTenant(userId, {
          getAgent: vi.fn((r: { agentId: string }) => Promise.resolve({ id: r.agentId })),
          resolveHandle: vi.fn().mockResolvedValue({ id: recipientId }),
          getDefaultAgent: vi.fn().mockResolvedValue({ id: recipientId }),
        }),
        temporal: { workflow: { start } },
        logger: createLogger('test', 'silent'),
      };
      const router = createSubscriber({ ...common, cursorName: userCursor });
      const agentRouter = createAgentMessageSubscriber({ ...common, cursorName: agentCursor });

      await Promise.all([router.drain(), agentRouter.drain()]);

      expect(await tasksOf(userEventId)).toHaveLength(1);
      const agentTasks = await tasksOf(messageEventId);
      expect(agentTasks).toHaveLength(1);
      expect(agentTasks[0]).toEqual({
        owner_agent_id: recipientId,
        goal: `Respond to a message from agent ${senderId}`,
        requested_by: `agent:${senderId}`,
        hop: 1,
        correlation_id: correlationId,
      });
      expect(JSON.stringify(agentTasks)).not.toContain(SECRET);
      expect(await countCreated()).toBe(2);

      // Each subscriber advanced only its own cursor; ULIDs sort by time, other packages'
      // DB tests append events concurrently so a cursor may legitimately pass ours.
      const [userLast, agentLast] = [await cursorOf(userCursor), await cursorOf(agentCursor)];
      expect(userLast >= userEventId).toBe(true);
      expect(agentLast >= messageEventId).toBe(true);
      expect(userCursor).not.toBe(agentCursor);
      expect(AGENT_MESSAGE_CURSOR_NAME).not.toBe(userCursor);

      // Redelivery: rewind only the agent-message cursor, as a restart or lookback would.
      await resetCursor(agentCursor);
      await Promise.all([router.drain(), agentRouter.drain()]);
      expect(await tasksOf(userEventId)).toHaveLength(1);
      expect(await tasksOf(messageEventId)).toHaveLength(1);
      expect(await countCreated()).toBe(2);
      expect((await cursorOf(userCursor)) >= userLast).toBe(true);

      // A fresh cursor also routes other tests' leftover events; count only this tenant's starts.
      const agentStarts = calls.filter(
        (call) => call.args[0].userId === userId && call.args[0].sourceEventId === messageEventId,
      );
      expect(agentStarts).toHaveLength(2);
      expect(new Set(agentStarts.map((c) => c.workflowId)).size).toBe(1);
      const recipientInput = agentStarts[0]?.args[0];
      expect(recipientInput?.userText).toContain('<untrusted_agent_message');
      expect(recipientInput?.userText).toContain(SECRET);
    },
    TIMEOUT_MS,
  );

  it(
    'drops a tainted over-hop message once with a dropped event and no task, even on redelivery',
    async () => {
      const hopMessageId = ulid();
      const hopEventId = ulid();
      const hopCursor = `test-hop-${suffix}`;
      const hop = 99;
      await withUserContext(runtime, userId, async (c) => {
        await c.query(
          `INSERT INTO runtime.agent_message
             (id, user_id, sender_agent_id, recipient_agent_id, thread_id, correlation_id,
              idempotency_key, hop, sender_task_id, text, event_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            ...[hopMessageId, userId, senderId, recipientId, threadId, correlationId],
            ...[`k-${hopMessageId}`, hop, ulid(), SECRET, hopEventId],
          ],
        );
        const payload = JSON.stringify({
          userId,
          senderAgentId: senderId,
          recipientAgentId: recipientId,
          threadId,
          correlationId,
          idempotencyKey: `k-${hopMessageId}`,
          hop,
          senderTaskId: ulid(),
          ...{ priority: 'normal', taint: ['web'] },
          messageId: hopMessageId,
        });
        await c.query(
          `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
           VALUES ($1, NULL, NULL, 'agent.message', $2, now(), $3, $4, 'untrusted')`,
          [hopEventId, payload, userId, `agent:${senderId}`],
        );
      });
      const start = vi.fn(() => Promise.resolve({}));
      const sub = createAgentMessageSubscriber({
        pool: scopePoolToTenant(runtime, userId),
        listenClientFactory: () => Promise.reject(new Error('unused')),
        agents: scopeAgentsToTenant(userId, {
          getAgent: vi.fn((r: { agentId: string }) => Promise.resolve({ id: r.agentId })),
          resolveHandle: vi.fn(),
          getDefaultAgent: vi.fn(),
        }),
        temporal: { workflow: { start } },
        logger: createLogger('test', 'silent'),
        cursorName: hopCursor,
      });
      try {
        await sub.drain();
        await resetCursor(hopCursor);
        await sub.drain();
        expect(await tasksOf(hopEventId)).toHaveLength(0);
        const dropped = await withUserContext(runtime, userId, async (c) => {
          const r = await c.query<{ payload: Record<string, unknown>; trust: string }>(
            `SELECT payload, trust FROM event_log.event
              WHERE type = 'agent.message.dropped' AND user_id = $1 AND payload->>'messageId' = $2`,
            [userId, hopMessageId],
          );
          return r.rows;
        });
        expect(dropped).toHaveLength(1);
        expect(dropped[0]?.trust).toBe('system');
        expect(dropped[0]?.payload).toMatchObject({ reason: 'hop_limit', stage: 'delivery', hop });
        expect(JSON.stringify(dropped)).not.toContain(SECRET);
      } finally {
        await resetCursor(hopCursor);
      }
    },
    TIMEOUT_MS,
  );

  // One agent.message row and event of a conversation, written as runtime_service.
  const seedChainMessage = (chain: string): Promise<{ messageId: string; eventId: string }> => {
    const ids = { messageId: ulid(), eventId: ulid() };
    return withUserContext(runtime, userId, async (c) => {
      await c.query(
        `INSERT INTO runtime.agent_message
           (id, user_id, sender_agent_id, recipient_agent_id, thread_id, correlation_id,
            idempotency_key, hop, sender_task_id, text, event_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, $9, $10)`,
        [
          ...[ids.messageId, userId, senderId, recipientId, ulid(), chain],
          ...[`k-${ids.messageId}`, ulid(), SECRET, ids.eventId],
        ],
      );
      const payload = JSON.stringify({
        userId,
        senderAgentId: senderId,
        recipientAgentId: recipientId,
        threadId: ulid(),
        correlationId: chain,
        idempotencyKey: `k-${ids.messageId}`,
        hop: 1,
        senderTaskId: ulid(),
        ...{ priority: 'normal', taint: ['web'] },
        messageId: ids.messageId,
      });
      await c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, NULL, 'agent.message', $2, now(), $3, $4, 'untrusted')`,
        [ids.eventId, payload, userId, `agent:${senderId}`],
      );
      return ids;
    });
  };

  const chainTaskCount = (chain: string): Promise<number> =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query('SELECT 1 FROM runtime.task WHERE correlation_id = $1', [chain]);
      return r.rowCount ?? 0;
    });

  const wakeDropsOf = (chain: string): Promise<number> =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query(
        `SELECT 1 FROM event_log.event
          WHERE type = 'agent.message.dropped' AND user_id = $1
            AND payload->>'correlationId' = $2 AND payload->>'reason' = 'wake_limit'`,
        [userId, chain],
      );
      return r.rowCount ?? 0;
    });

  it(
    'caps tainted wakes per conversation under parallel drains; user-originated tasks are not capped',
    async () => {
      const { maxWakesPerCorrelation: cap } = DEFAULT_AGENT_MESSAGE_LIMITS;
      const extra = 2;
      const chain = ulid();
      for (let i = 0; i < cap + extra; i += 1) await seedChainMessage(chain);

      const cursors = Array.from({ length: 4 }, (_, i) => `test-wake-${String(i)}-${suffix}`);
      const start = vi.fn(() => Promise.resolve({}));
      const common = {
        pool: scopePoolToTenant(runtime, userId),
        listenClientFactory: () => Promise.reject(new Error('unused')),
        agents: scopeAgentsToTenant(userId, {
          getAgent: vi.fn((r: { agentId: string }) => Promise.resolve({ id: r.agentId })),
          resolveHandle: vi.fn().mockResolvedValue({ id: recipientId }),
          getDefaultAgent: vi.fn().mockResolvedValue({ id: recipientId }),
        }),
        temporal: { workflow: { start } },
        logger: createLogger('test', 'silent'),
      };
      const subs = cursors.map((cursorName) =>
        createAgentMessageSubscriber({ ...common, cursorName }),
      );
      try {
        await Promise.all(subs.map((s) => s.drain()));
        expect(await chainTaskCount(chain)).toBe(cap);
        expect(await wakeDropsOf(chain)).toBe(extra);

        // Redelivery on every cursor, again in parallel, changes nothing.
        await Promise.all(cursors.map((name) => resetCursor(name)));
        await Promise.all(subs.map((s) => s.drain()));
        expect(await chainTaskCount(chain)).toBe(cap);
        expect(await wakeDropsOf(chain)).toBe(extra);

        // A user-originated task has no correlation id, so the capped chain does not affect it.
        const userEvent = ulid();
        await withUserContext(admin, userId, async (c) => {
          const payload = JSON.stringify({ threadId: ulid(), text: 'hello', mentions: [] });
          await c.query(
            `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
             VALUES ($1, NULL, NULL, 'message.received', $2, now(), $3, 'web-app', 'user')`,
            [userEvent, payload, userId],
          );
        });
        const userCursorName = `test-wake-user-${suffix}`;
        cursors.push(userCursorName);
        await createSubscriber({ ...common, cursorName: userCursorName }).drain();
        const userTasks = await tasksOf(userEvent);
        expect(userTasks).toHaveLength(1);
        expect(userTasks[0]).toMatchObject({ requested_by: 'user', correlation_id: null });
        expect(await chainTaskCount(chain)).toBe(cap);
      } finally {
        await Promise.all(cursors.map((name) => resetCursor(name)));
      }
    },
    TIMEOUT_MS,
  );
});
