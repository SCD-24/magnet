import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  B,
  EVENT_SQL,
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  TASK_SQL,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
} from './__fixtures__/db.js';

describe('0025_agent_message_text_read (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, '0025_agent_message_text_read.sql'), 'utf8');

  it('grants only SELECT (text) on runtime.agent_message to platform_api_reader', () => {
    const statements = sql.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('--'));
    expect(statements).toEqual([
      'GRANT SELECT (text) ON runtime.agent_message TO platform_api_reader;',
    ]);
  });
});

const PG_CHECK_VIOLATION = '23514';

const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const MESSAGE_SQL = `INSERT INTO runtime.agent_message
  (id, user_id, sender_agent_id, recipient_agent_id, thread_id, correlation_id, idempotency_key,
   hop, sender_task_id, text, event_id)
  VALUES ($1, $2, $3, $4, $5, $5, $6, 0, $5, 'hello', $7)`;
const AGENT_EVENT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust)
  VALUES ($1, $2, 'agent.message', now(), $3, $4)`;
const DROPPED_EVENT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust)
  VALUES ($1, $2, $3, now(), $4, $5)`;

const a1 = fixture('A1');
const a2 = fixture('A2');
const b1 = fixture('B1');

/** Seed users A and B, agents a1/a2 owned by A and b1 owned by B (as the migrator). */
async function seed(c: pg.Client): Promise<void> {
  await asTenant(c, A);
  await c.query(USER_SQL, [A, `am-${A}`]);
  await c.query(AGENT_SQL, [a1, A]);
  await c.query(AGENT_SQL, [a2, A]);
  await asTenant(c, B);
  await c.query(USER_SQL, [B, `am-${B}`]);
  await c.query(AGENT_SQL, [b1, B]);
  await asTenant(c, A);
}

const send = (
  c: pg.Client,
  id: string,
  user: string,
  sender: string,
  recipient: string,
  key = 'k1',
): Promise<unknown> =>
  c.query(MESSAGE_SQL, [id, user, sender, recipient, fixture('F'), key, fixture('E')]);

describe.skipIf(!dbUrl)('agent messages (0020, integration)', () => {
  it('lets runtime_service insert a message between two agents of the tenant', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE runtime_service');
      await send(c, fixture('1'), A, a1, a2);
    });
  });

  it('denies self-sends, foreign recipients/senders and a mismatched user_id', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE runtime_service');
      const bad = (id: string, user: string, s: string, r: string): Promise<void> =>
        expectDenied(
          c,
          MESSAGE_SQL,
          [id, user, s, r, fixture('F'), 'k1', fixture('E')],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      await bad(fixture('2'), A, a1, a1);
      await bad(fixture('3'), A, a1, b1);
      await bad(fixture('4'), A, b1, a1);
      await bad(fixture('5'), B, a1, a2);
    });
  });

  it('enforces (user_id, sender_agent_id, idempotency_key) uniqueness', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE runtime_service');
      await send(c, fixture('1'), A, a1, a2);
      await expectDenied(
        c,
        MESSAGE_SQL,
        [fixture('2'), A, a1, a2, fixture('F'), 'k1', fixture('E')],
        PG_UNIQUE_VIOLATION,
      );
      await send(c, fixture('3'), A, a1, a2, 'k2');
    });
  });

  it('isolates tenants on read', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE runtime_service');
      await send(c, fixture('1'), A, a1, a2);
      const read = 'SELECT id FROM runtime.agent_message';
      expect((await c.query(read)).rowCount).toBe(1);
      await c.query('RESET ROLE');
      await asTenant(c, B);
      await c.query('SET LOCAL ROLE runtime_service');
      expect((await c.query(read)).rowCount).toBe(0);
    });
  });

  it('keeps messages immutable for runtime_service', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE runtime_service');
      await send(c, fixture('1'), A, a1, a2);
      await expectDenied(
        c,
        "UPDATE runtime.agent_message SET text = 'x' WHERE id = $1",
        [fixture('1')],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        'DELETE FROM runtime.agent_message WHERE id = $1',
        [fixture('1')],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('lets platform_api_reader read the envelope and text for its own tenant only (0025)', async () => {
    await inTx(async (c) => {
      await seed(c);
      await send(c, fixture('1'), A, a1, a2);
      await c.query('SET LOCAL ROLE platform_api_reader');
      const read = 'SELECT id, sender_agent_id, text FROM runtime.agent_message';
      const res = await c.query<{ id: string; sender_agent_id: string; text: string }>(read);
      expect(res.rows).toEqual([{ id: fixture('1'), sender_agent_id: a1, text: 'hello' }]);
      await c.query('RESET ROLE');
      await asTenant(c, B);
      await c.query('SET LOCAL ROLE platform_api_reader');
      expect((await c.query(read)).rowCount).toBe(0);
    });
  });

  it('keeps platform_api_reader read-only on runtime.agent_message', async () => {
    await inTx(async (c) => {
      await seed(c);
      await send(c, fixture('1'), A, a1, a2);
      await c.query('SET LOCAL ROLE platform_api_reader');
      await expectDenied(
        c,
        MESSAGE_SQL,
        [fixture('2'), A, a1, a2, fixture('F'), 'k2', fixture('E')],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        "UPDATE runtime.agent_message SET text = 'x' WHERE id = $1",
        [fixture('1')],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        'DELETE FROM runtime.agent_message WHERE id = $1',
        [fixture('1')],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('allows runtime_service only untrusted agent:* agent.message events plus task events', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE runtime_service');
      await c.query(AGENT_EVENT_SQL, [fixture('1'), A, `agent:${a1}`, 'untrusted']);
      await expectDenied(
        c,
        AGENT_EVENT_SQL,
        [fixture('2'), A, `agent:${a1}`, 'system'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        AGENT_EVENT_SQL,
        [fixture('3'), A, 'test', 'untrusted'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await c.query(EVENT_SQL, [fixture('4'), A, 'task.created', null]);
    });
  });

  it('allows runtime_service agent.message.dropped only as system from agent-runtime (0024)', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE runtime_service');
      await c.query(DROPPED_EVENT_SQL, [
        fixture('1'),
        A,
        'agent.message.dropped',
        'agent-runtime',
        'system',
      ]);
      const denied: [string, string, string, string][] = [
        [fixture('2'), 'agent.message.dropped', 'agent-runtime', 'untrusted'],
        [fixture('3'), 'agent.message.dropped', `agent:${a1}`, 'system'],
        [fixture('4'), 'agent.message.other', 'agent-runtime', 'system'],
      ];
      for (const [id, type, source, trust] of denied) {
        await expectDenied(
          c,
          DROPPED_EVENT_SQL,
          [id, A, type, source, trust],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      }
    });
  });

  it('adds hop and correlation_id to runtime.task', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE runtime_service');
      await c.query(TASK_SQL, [fixture('1'), A, fixture('2')]);
      const row = await c.query<{ hop: number; correlation_id: string | null }>(
        'SELECT hop, correlation_id FROM runtime.task WHERE id = $1',
        [fixture('1')],
      );
      expect(row.rows[0]).toEqual({ hop: 0, correlation_id: null });
      await c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, source_event_id, hop, correlation_id)
         VALUES ($1, $2, $2, 'normal', 0, $3, 2, $4)`,
        [fixture('5'), A, fixture('6'), fixture('7')],
      );
      const set = await c.query<{ hop: number; correlation_id: string }>(
        'SELECT hop, correlation_id FROM runtime.task WHERE id = $1',
        [fixture('5')],
      );
      expect(set.rows[0]).toEqual({ hop: 2, correlation_id: fixture('7') });
      await expectDenied(
        c,
        `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, source_event_id, hop)
         VALUES ($1, $2, $2, 'normal', 0, $3, -1)`,
        [fixture('8'), A, fixture('9')],
        PG_CHECK_VIOLATION,
      );
    });
  });
});
