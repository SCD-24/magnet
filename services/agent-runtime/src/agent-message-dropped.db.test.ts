import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { recordDropped } from './agent-message-dropped.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 60_000;
const CONCURRENT_CALLS = 12;
const ROUNDS = 50;

describe.skipIf(!DATABASE_URL)('recordDropped pause records against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const senderId = ulid();
  const recipientId = ulid();
  const taskId = ulid();

  beforeAll(async () => {
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `dropped-${userId}`,
      ]);
      for (const id of [senderId, recipientId]) {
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

  type Reason = 'hop_limit' | 'wake_limit';
  /** `messageId` null: a send-stage drop, refused before a message row exists. */
  const payload = (
    correlationId: string,
    threadId: string,
    reason: Reason,
    messageId: string | null = ulid(),
    heldAgentIds: string[] = [recipientId],
    recipient: string = recipientId,
  ) => ({
    ...{ reason, stage: 'delivery' as const, userId, senderAgentId: senderId },
    ...{ recipientAgentId: recipient, senderTaskId: taskId, heldAgentIds },
    ...(messageId === null ? {} : { messageId }),
    ...{ correlationId, threadId, hop: 4, limit: 3 },
  });

  const rowsOf = (correlationId: string) =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query(
        `SELECT payload FROM event_log.event
          WHERE type = 'agent.message.dropped' AND user_id = $1 AND payload->>'correlationId' = $2`,
        [userId, correlationId],
      );
      return r.rows;
    });

  const record = (p: ReturnType<typeof payload>) =>
    withUserContext(runtime, userId, (c) => recordDropped(c, ulid, p));

  it(
    'H7 concurrent drops of one (thread, correlation, reason, message) leave exactly one row',
    async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const correlationId = ulid();
        const threadId = ulid();
        const messageId = ulid();
        const results = await Promise.all(
          Array.from({ length: CONCURRENT_CALLS }, () =>
            record(payload(correlationId, threadId, 'hop_limit', messageId)),
          ),
        );
        expect(results.filter(Boolean)).toHaveLength(1);
        expect(await rowsOf(correlationId)).toHaveLength(1);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'a different reason or thread of the same correlation is its own row',
    async () => {
      const correlationId = ulid();
      const threadId = ulid();
      const messageId = ulid();
      expect(await record(payload(correlationId, threadId, 'hop_limit', messageId))).toBe(true);
      expect(await record(payload(correlationId, threadId, 'wake_limit', messageId))).toBe(true);
      expect(await record(payload(correlationId, ulid(), 'hop_limit', messageId))).toBe(true);
      expect(await record(payload(correlationId, threadId, 'hop_limit', messageId))).toBe(false);
      expect(await rowsOf(correlationId)).toHaveLength(3);
    },
    TIMEOUT_MS,
  );

  it(
    'two different messages in one (thread, correlation, reason) are two rows with their own held agents',
    async () => {
      const correlationId = ulid();
      const threadId = ulid();
      const [a, b] = [ulid(), ulid()];
      expect(await record(payload(correlationId, threadId, 'hop_limit', ulid(), [a]))).toBe(true);
      expect(await record(payload(correlationId, threadId, 'hop_limit', ulid(), [b]))).toBe(true);
      const rows = await rowsOf(correlationId);
      expect(rows).toHaveLength(2);
      const held = rows.map((r: { payload: { heldAgentIds: string[] } }) => r.payload.heldAgentIds);
      expect(held.sort()).toEqual([[a], [b]].sort());
    },
    TIMEOUT_MS,
  );

  it(
    'concurrent wake_limit drops for two recipients of one message leave exactly one row each',
    async () => {
      const correlationId = ulid();
      const threadId = ulid();
      const messageId = ulid();
      const other = ulid();
      const calls = [recipientId, other].flatMap((who) =>
        Array.from({ length: CONCURRENT_CALLS }, () =>
          record(payload(correlationId, threadId, 'wake_limit', messageId, [who], who)),
        ),
      );
      const results = await Promise.all(calls);
      expect(results.filter(Boolean)).toHaveLength(2);
      const rows = await rowsOf(correlationId);
      expect(rows).toHaveLength(2);
      const held = rows.map((r: { payload: { heldAgentIds: string[] } }) => r.payload.heldAgentIds);
      expect(held.sort()).toEqual([[recipientId], [other]].sort());
    },
    TIMEOUT_MS,
  );

  it(
    'concurrent drops without a messageId (send stage) leave exactly one row',
    async () => {
      const correlationId = ulid();
      const threadId = ulid();
      const results = await Promise.all(
        Array.from({ length: CONCURRENT_CALLS }, () =>
          record(payload(correlationId, threadId, 'hop_limit', null)),
        ),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await rowsOf(correlationId)).toHaveLength(1);
    },
    TIMEOUT_MS,
  );
});
