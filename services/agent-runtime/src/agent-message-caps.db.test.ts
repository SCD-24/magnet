import { withUserContext } from '@magnet/db';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { DEFAULT_AGENT_MESSAGE_LIMITS } from '@magnet/runtime-contracts';
import type { SendAgentMessageInput } from '@magnet/runtime-contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { createSendAgentMessage } from './agent-message.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const TEXT = 'a-message-body-that-must-not-reach-the-dropped-event';
const MAX_FAN_OUT = 2;
const MAX_FAN_OUT_CONCURRENT = DEFAULT_AGENT_MESSAGE_LIMITS.maxFanOutPerTask;

describe.skipIf(!DATABASE_URL)('agent message caps against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const senderId = ulid();
  const recipientId = ulid();
  const fanTaskId = ulid();
  const hopTaskId = ulid();
  const correlationId = ulid();
  const limits = { ...DEFAULT_AGENT_MESSAGE_LIMITS, maxFanOutPerTask: MAX_FAN_OUT };
  const allow = { outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome;
  const proposeAction = vi.fn(() => Promise.resolve(allow));
  const sendWith = (l: typeof limits) =>
    createSendAgentMessage({
      pool: runtime,
      agents: { resolveHandle: () => Promise.resolve({ id: recipientId }) },
      guard: { proposeAction },
      newId: ulid,
      limits: l,
    });
  const send = sendWith(limits);

  const request = (
    taskId: string,
    requestId: string,
    user = userId,
    sender = senderId,
  ): SendAgentMessageInput => ({
    userId: user,
    taskId,
    senderAgentId: sender,
    definitionVersion: '1',
    requestId,
    input: { recipient: '@peer', text: TEXT },
  });

  const insertTask = (
    c: pg.PoolClient,
    id: string,
    hop: number,
    corr: string | null,
    user = userId,
    owner = senderId,
  ) =>
    c.query(
      `INSERT INTO runtime.task
         (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
          source_event_id, requested_by, hop, correlation_id)
       VALUES ($1, $2, 'cap test', 'queued', $3, $4, 'normal', 0, $5, 'user', $6, $7)`,
      [id, owner, `wf-${id}`, user, ulid(), hop, corr],
    );

  beforeAll(async () => {
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `caps-${userId}`,
      ]);
      for (const id of [senderId, recipientId]) {
        await c.query(
          `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
          [id, userId],
        );
      }
    });
    await withUserContext(runtime, userId, async (c) => {
      await insertTask(c, fanTaskId, 0, null);
      await insertTask(c, hopTaskId, DEFAULT_AGENT_MESSAGE_LIMITS.maxHops, correlationId);
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const messageCount = (taskId: string): Promise<number> =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query(
        'SELECT 1 FROM runtime.agent_message WHERE sender_task_id = $1 AND user_id = $2',
        [taskId, userId],
      );
      return r.rowCount ?? 0;
    });

  const droppedOf = (taskId: string) =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query<{ payload: Record<string, unknown>; trust: string; source: string }>(
        `SELECT payload, trust, source FROM event_log.event
          WHERE type = 'agent.message.dropped' AND user_id = $1 AND task_id = $2`,
        [userId, taskId],
      );
      return r.rows;
    });

  it(
    'refuses a send over the per-task fan-out cap and records one dropped event',
    async () => {
      expect(await send(request(fanTaskId, ulid()))).toMatchObject({ status: 'sent' });
      const retryId = ulid();
      expect(await send(request(fanTaskId, retryId))).toMatchObject({ status: 'sent' });
      const over = await send(request(fanTaskId, ulid()));
      expect(over).toMatchObject({ status: 'rejected' });
      expect(over.status === 'rejected' ? over.error : '').toContain('fanout_limit');
      expect(await messageCount(fanTaskId)).toBe(MAX_FAN_OUT);

      // A retry of an already-written send is not counted against the cap.
      expect(await send(request(fanTaskId, retryId))).toMatchObject({
        status: 'sent',
        duplicate: true,
      });
      expect(await messageCount(fanTaskId)).toBe(MAX_FAN_OUT);

      const dropped = await droppedOf(fanTaskId);
      expect(dropped).toHaveLength(1);
      expect(dropped[0]).toMatchObject({ trust: 'system', source: 'agent-runtime' });
      expect(dropped[0]?.payload).toMatchObject({
        reason: 'fanout_limit',
        stage: 'send',
        limit: MAX_FAN_OUT,
      });
      expect(JSON.stringify(dropped)).not.toContain(TEXT);
    },
    TIMEOUT_MS,
  );

  it(
    'holds the fan-out cap under concurrent sends from one task',
    async () => {
      const burst = 2 * MAX_FAN_OUT_CONCURRENT;
      const taskId = ulid();
      await withUserContext(runtime, userId, (c) => insertTask(c, taskId, 0, null));
      const sendConcurrent = sendWith({
        ...DEFAULT_AGENT_MESSAGE_LIMITS,
        maxFanOutPerTask: MAX_FAN_OUT_CONCURRENT,
      });
      const results = await Promise.all(
        Array.from({ length: burst }, () => sendConcurrent(request(taskId, ulid()))),
      );
      expect(results.filter((r) => r.status === 'sent')).toHaveLength(MAX_FAN_OUT_CONCURRENT);
      const refused = results.filter((r) => r.status === 'rejected');
      expect(refused).toHaveLength(burst - MAX_FAN_OUT_CONCURRENT);
      for (const r of refused) {
        expect(r.status === 'rejected' ? r.error : '').toContain('fanout_limit');
      }
      expect(await messageCount(taskId)).toBe(MAX_FAN_OUT_CONCURRENT);
      const dropped = await droppedOf(taskId);
      expect(dropped).toHaveLength(burst - MAX_FAN_OUT_CONCURRENT);
      for (const d of dropped) {
        expect(d.payload).toMatchObject({ reason: 'fanout_limit', stage: 'send' });
      }
    },
    TIMEOUT_MS,
  );

  it(
    'holds the hourly per-user cap under concurrent sends from many tasks',
    async () => {
      const hourlyUser = ulid();
      const hourlySender = ulid();
      const hourlyRecipient = ulid();
      const burst = 8;
      const cap = 3;
      const taskIds = Array.from({ length: burst }, () => ulid());
      await withUserContext(admin, hourlyUser, async (c) => {
        await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          hourlyUser,
          `caps-hourly-${hourlyUser}`,
        ]);
        for (const id of [hourlySender, hourlyRecipient]) {
          await c.query(
            `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
            [id, hourlyUser],
          );
        }
      });
      await withUserContext(runtime, hourlyUser, async (c) => {
        for (const id of taskIds) await insertTask(c, id, 0, null, hourlyUser, hourlySender);
      });
      const sendHourly = createSendAgentMessage({
        pool: runtime,
        agents: { resolveHandle: () => Promise.resolve({ id: hourlyRecipient }) },
        guard: { proposeAction },
        newId: ulid,
        limits: { ...DEFAULT_AGENT_MESSAGE_LIMITS, maxPerUserPerHour: cap },
      });
      const results = await Promise.all(
        taskIds.map((id) => sendHourly(request(id, ulid(), hourlyUser, hourlySender))),
      );
      expect(results.filter((r) => r.status === 'sent')).toHaveLength(cap);
      const refused = results.filter((r) => r.status === 'rejected');
      expect(refused).toHaveLength(burst - cap);
      for (const r of refused) {
        expect(r.status === 'rejected' ? r.error : '').toContain('rate_limit');
      }
      await withUserContext(runtime, hourlyUser, async (c) => {
        const rows = await c.query('SELECT 1 FROM runtime.agent_message WHERE user_id = $1', [
          hourlyUser,
        ]);
        expect(rows.rowCount).toBe(cap);
        const drops = await c.query<{ payload: Record<string, unknown> }>(
          `SELECT payload FROM event_log.event
            WHERE type = 'agent.message.dropped' AND user_id = $1`,
          [hourlyUser],
        );
        expect(drops.rows).toHaveLength(burst - cap);
        for (const d of drops.rows) {
          expect(d.payload).toMatchObject({ reason: 'rate_limit', stage: 'send', limit: cap });
        }
      });
    },
    TIMEOUT_MS,
  );

  it(
    'refuses a send over the hop limit before the Guard, writing no message',
    async () => {
      const before = proposeAction.mock.calls.length;
      const res = await send(request(hopTaskId, ulid()));
      expect(res).toMatchObject({ status: 'rejected' });
      expect(res.status === 'rejected' ? res.error : '').toContain('hop_limit');
      expect(proposeAction.mock.calls.length).toBe(before);
      expect(await messageCount(hopTaskId)).toBe(0);
      const dropped = await droppedOf(hopTaskId);
      expect(dropped).toHaveLength(1);
      expect(dropped[0]?.payload).toMatchObject({
        reason: 'hop_limit',
        stage: 'send',
        hop: DEFAULT_AGENT_MESSAGE_LIMITS.maxHops + 1,
      });
    },
    TIMEOUT_MS,
  );

  it(
    'records one pause per chain: repeated and concurrent send-stage hop refusals (no messageId) add no row',
    async () => {
      const results = await Promise.all(
        Array.from({ length: 5 }, () => send(request(hopTaskId, ulid()))),
      );
      for (const res of results) {
        expect(res.status === 'rejected' ? res.error : '').toContain('hop_limit');
      }
      expect(await messageCount(hopTaskId)).toBe(0);
      expect(await droppedOf(hopTaskId)).toHaveLength(1);
    },
    TIMEOUT_MS,
  );
});
