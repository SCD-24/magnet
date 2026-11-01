import { createPool, withUserContext } from '@magnet/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { listThreadEvents } from './events.js';
import { insertAgentPair } from './test-helpers.js';

const databaseUrl = process.env.DATABASE_URL;
const USER = ulid();
const LIMIT = 50;

const INSERT_MESSAGE = `INSERT INTO runtime.agent_message
  (id, user_id, sender_agent_id, recipient_agent_id, thread_id, correlation_id,
   idempotency_key, hop, sender_task_id, text, event_id, kind, in_reply_to)
  VALUES ($1, $2, $3, $4, $5, $5, $6, 1, $7, $8, $9, $10, $11)`;

const INSERT_EVENT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, NULL, NULL, 'agent.message', $2, now(), $3, $4, 'untrusted')`;

describe.skipIf(databaseUrl === undefined)(
  'delegation rows in thread history (requires DATABASE_URL)',
  () => {
    const admin = createPool(databaseUrl ?? '');
    // Reads run as platform_api_reader so the column grants on kind and in_reply_to are real.
    const reader = createPool(databaseUrl ?? '');
    reader.on('connect', (c) => void c.query('SET ROLE platform_api_reader'));

    let agents: { senderAgentId: string; recipientAgentId: string };

    beforeAll(async () => {
      agents = await insertAgentPair(admin, USER);
    });

    afterAll(async () => {
      await reader.end();
      await admin.end();
    });

    interface Seed {
      sender: string;
      recipient: string;
      threadId: string;
      kind: string;
      payloadThreadId: string;
      senderThreadId?: string;
      inReplyTo?: string;
    }

    async function insert(s: Seed): Promise<{ eventId: string; messageId: string }> {
      const eventId = ulid();
      const messageId = ulid();
      const payload = JSON.stringify({
        messageId,
        threadId: s.payloadThreadId,
        ...(s.senderThreadId === undefined ? {} : { senderThreadId: s.senderThreadId }),
      });
      const row = [messageId, USER, s.sender, s.recipient, s.threadId, `k-${messageId}`];
      await withUserContext(admin, USER, async (c) => {
        await c.query(INSERT_MESSAGE, [
          ...row,
          ulid(),
          `text-${s.kind}`,
          eventId,
          s.kind,
          s.inReplyTo ?? null,
        ]);
        await c.query(INSERT_EVENT, [eventId, payload, USER, `agent:${s.sender}`]);
      });
      return { eventId, messageId };
    }

    it('returns the delegation in the parent thread and kind/in_reply_to on the result', async () => {
      const { senderAgentId: lead, recipientAgentId: worker } = agents;
      const parent = ulid();
      const child = ulid();
      const delegation = await insert({
        sender: lead,
        recipient: worker,
        threadId: child,
        kind: 'delegation',
        payloadThreadId: child,
        senderThreadId: parent,
      });
      const result = await insert({
        sender: worker,
        recipient: lead,
        threadId: parent,
        kind: 'delegation_result',
        payloadThreadId: parent,
        inReplyTo: delegation.messageId,
      });

      const parentItems = await listThreadEvents(reader, USER, parent, null, LIMIT);
      expect(parentItems.map((i) => i.id)).toEqual([delegation.eventId, result.eventId]);
      expect(parentItems[0]).toMatchObject({ kind: 'delegation', sender_thread_id: parent });
      expect(parentItems[1]).toMatchObject({
        kind: 'delegation_result',
        in_reply_to: delegation.messageId,
      });

      const childItems = await listThreadEvents(reader, USER, child, null, LIMIT);
      expect(childItems.map((i) => i.id)).toEqual([delegation.eventId]);
    });

    it('does not show an ordinary message in its sender thread', async () => {
      const { senderAgentId: a, recipientAgentId: b } = agents;
      const parent = ulid();
      const other = ulid();
      const sent = await insert({
        sender: a,
        recipient: b,
        threadId: other,
        kind: 'message',
        payloadThreadId: other,
        senderThreadId: parent,
      });
      const items = await listThreadEvents(reader, USER, parent, null, LIMIT);
      expect(items.map((i) => i.id)).not.toContain(sent.eventId);
    });
  },
);
