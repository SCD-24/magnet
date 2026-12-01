import { withUserContext } from '@magnet/db';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { createSendAgentMessage } from './agent-message.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;

/**
 * #1214: an explicit reply (send_agent_message with in_reply_to) whose target thread was archived
 * is refused and writes nothing. The archive is read as runtime_service under row-level security,
 * as in production (the unit tests use a fake pool).
 */
describe.skipIf(!DATABASE_URL)('agent-message reply into an archived thread (postgres)', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const otherUserId = ulid();
  const askerId = ulid();
  const answererId = ulid();
  const allow = { outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome;
  const send = createSendAgentMessage({
    pool: runtime,
    agents: { resolveHandle: () => Promise.resolve({ id: askerId }) },
    guard: { proposeAction: vi.fn(() => Promise.resolve(allow)) },
    newId: ulid,
  });

  beforeAll(async () => {
    for (const [id, name] of [
      [userId, 'ra'],
      [otherUserId, 'rb'],
    ] as const) {
      await withUserContext(admin, id, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          id,
          `${name}-${id}`,
        ]),
      );
    }
    await withUserContext(admin, userId, async (c) => {
      for (const id of [askerId, answererId]) {
        await c.query(
          `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
          [id, userId],
        );
      }
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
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

  /** The answerer's running task, and the asker's message to it sent from `askerThread`. */
  async function seed(askerThread: string): Promise<{ taskId: string; parentId: string }> {
    const taskId = ulid();
    const parentId = ulid();
    const eventId = ulid();
    const key = `k-${parentId}`;
    await withUserContext(runtime, userId, async (c) => {
      await c.query(
        `INSERT INTO runtime.task
           (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
            source_event_id, requested_by, hop)
         VALUES ($1, $2, 'reply test', 'running', $3, $4, 'normal', 0, $5, 'user', 1)`,
        [taskId, answererId, `wf-${taskId}`, userId, ulid()],
      );
      await c.query(
        `INSERT INTO runtime.agent_message
           (id, user_id, sender_agent_id, recipient_agent_id, thread_id, correlation_id,
            idempotency_key, hop, sender_task_id, text, event_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, 'question', $9)`,
        [parentId, userId, askerId, answererId, parentId, ulid(), key, ulid(), eventId],
      );
      const payload = JSON.stringify({
        ...{ userId, senderAgentId: askerId, recipientAgentId: answererId, threadId: parentId },
        ...{ correlationId: ulid(), idempotencyKey: key, hop: 1, senderTaskId: ulid() },
        ...{ priority: 'normal', messageId: parentId, senderThreadId: askerThread },
      });
      await c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, NULL, 'agent.message', $2, now(), $3, $4, 'untrusted')`,
        [eventId, payload, userId, `agent:${askerId}`],
      );
    });
    return { taskId, parentId };
  }

  const reply = (taskId: string, parentId: string) =>
    send({
      userId,
      taskId,
      senderAgentId: answererId,
      definitionVersion: '1',
      requestId: ulid(),
      input: { recipient: '@asker', text: 'answer', in_reply_to: parentId },
    });

  const messagesIn = (thread: string): Promise<number> =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query(
        'SELECT 1 FROM runtime.agent_message WHERE thread_id = $1 AND user_id = $2 AND sender_agent_id = $3',
        [thread, userId, answererId],
      );
      return r.rowCount ?? 0;
    });

  it(
    'refuses a reply into the asker thread after /archive and writes no message',
    async () => {
      const askerThread = ulid();
      const { taskId, parentId } = await seed(askerThread);
      await archive(userId, askerThread);
      const result = await reply(taskId, parentId);
      expect(result).toMatchObject({ status: 'rejected' });
      expect(result.status === 'rejected' ? result.error : '').toContain('archived');
      expect(await messagesIn(askerThread)).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    'delivers a reply into the asker thread while it is not archived',
    async () => {
      const askerThread = ulid();
      const { taskId, parentId } = await seed(askerThread);
      expect(await reply(taskId, parentId)).toMatchObject({ status: 'sent' });
      expect(await messagesIn(askerThread)).toBe(1);
    },
    TIMEOUT_MS,
  );

  it(
    'does not read another user archive state: their archived thread id changes nothing',
    async () => {
      const askerThread = ulid();
      const { taskId, parentId } = await seed(askerThread);
      await archive(otherUserId, askerThread);
      expect(await reply(taskId, parentId)).toMatchObject({ status: 'sent' });
      expect(await messagesIn(askerThread)).toBe(1);
    },
    TIMEOUT_MS,
  );
});
