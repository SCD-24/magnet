// Integration half of the 0069 agent delegation migration; needs DATABASE_URL (test:integration).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const DELEGATION_FILE = '0069_agent_delegation.sql';
const PG_CHECK_VIOLATION = '23514';

const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const MESSAGE_SQL = `INSERT INTO runtime.agent_message
  (id, user_id, sender_agent_id, recipient_agent_id, thread_id, correlation_id, idempotency_key,
   hop, sender_task_id, text, event_id)
  VALUES ($1, $2, $3, $4, $5, $5, $6, 0, $5, 'hello', $7)`;
const KIND_SQL = `INSERT INTO runtime.agent_message
  (id, user_id, sender_agent_id, recipient_agent_id, thread_id, correlation_id, idempotency_key,
   hop, sender_task_id, text, event_id, kind)
  VALUES ($1, $2, $3, $4, $5, $5, $6, 0, $5, 'hello', $7, $8)`;

const a1 = fixture('A1');
const a2 = fixture('A2');
const thread = fixture('F');
const event = fixture('E');

/** Seed user A with agents a1 and a2 (as the tenant, so the RLS checks pass). */
async function seed(c: pg.Client): Promise<void> {
  await asTenant(c, A);
  await c.query(USER_SQL, [A, `ad-${A}`]);
  await c.query(AGENT_SQL, [a1, A]);
  await c.query(AGENT_SQL, [a2, A]);
}

/** Insert a message from a1 to a2; omitting kind exercises the column default. */
const send = (c: pg.Client, id: string, key: string, kind?: string): Promise<unknown> =>
  kind === undefined
    ? c.query(MESSAGE_SQL, [id, A, a1, a2, thread, key, event])
    : c.query(KIND_SQL, [id, A, a1, a2, thread, key, event, kind]);

describe.skipIf(!dbUrl)('agent delegation kind (0069, integration)', () => {
  it('defaults kind to message for a row written without it', async () => {
    await inTx(async (c) => {
      await seed(c);
      await send(c, fixture('1'), 'k1');
      const read = await c.query<{ kind: string }>(
        'SELECT kind FROM runtime.agent_message WHERE id = $1',
        [fixture('1')],
      );
      expect(read.rows[0]?.kind).toBe('message');
    });
  });

  it('accepts delegation and delegation_result and rejects any other kind', async () => {
    await inTx(async (c) => {
      await seed(c);
      await send(c, fixture('2'), 'k2', 'delegation');
      await send(c, fixture('3'), 'k3', 'delegation_result');
      await expectDenied(
        c,
        KIND_SQL,
        [fixture('4'), A, a1, a2, thread, 'k4', event, 'bogus'],
        PG_CHECK_VIOLATION,
      );
    });
  });

  it('lets platform_api_reader select kind', async () => {
    await inTx(async (c) => {
      await seed(c);
      await send(c, fixture('5'), 'k5', 'delegation');
      await c.query('SET LOCAL ROLE platform_api_reader');
      const read = await c.query<{ id: string; kind: string }>(
        'SELECT id, kind FROM runtime.agent_message WHERE id = $1',
        [fixture('5')],
      );
      expect(read.rows).toEqual([{ id: fixture('5'), kind: 'delegation' }]);
    });
  });

  it('re-applies cleanly and keeps exactly one kind constraint', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, DELEGATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      const constraints = await c.query<{ n: string }>(
        `SELECT count(*) AS n FROM pg_constraint
          WHERE conrelid = 'runtime.agent_message'::regclass AND conname = 'agent_message_kind_check'`,
      );
      expect(constraints.rows[0]?.n).toBe('1');
      await seed(c);
      await expectDenied(
        c,
        KIND_SQL,
        [fixture('6'), A, a1, a2, thread, 'k6', event, 'bogus'],
        PG_CHECK_VIOLATION,
      );
    });
  });
});
