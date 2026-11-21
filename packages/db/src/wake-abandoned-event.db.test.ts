import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const WAKE_TYPE = 'agent_wake.event_abandoned';
const WAKE_FILE = '0065_wake_abandoned_event.sql';

const INSERT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust, payload)
  VALUES ($1, $2, $3, now(), $4, $5, $6::jsonb)`;

/** Positional args for INSERT_SQL with a text-free wake-abandoned payload. */
function args(user: string, type: string, source: string, trust: string): unknown[] {
  const payload = {
    subscriber: 'agent-runtime',
    code: 'max_attempts',
    eventId: 'E',
    attempts: 3,
    ageMs: 1000,
  };
  return [randomUlid(), user, type, source, trust, JSON.stringify(payload)];
}

describe.skipIf(!dbUrl)('agent_wake.event_abandoned event (0065, integration)', () => {
  const user = fixture('WA1');
  const other = fixture('WA2');

  it('lets runtime_service append it for its tenant', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE runtime_service');
      const res = await c.query(INSERT_SQL, args(user, WAKE_TYPE, 'agent-runtime', 'system'));
      expect(res.rowCount).toBe(1);
    });
  });

  it('refuses unlisted types and other trust or source', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE runtime_service');
      for (const type of ['agent_wake.other', 'message.received', 'room.pause_resumed']) {
        await expectDenied(
          c,
          INSERT_SQL,
          args(user, type, 'agent-runtime', 'system'),
          PG_INSUFFICIENT_PRIVILEGE,
        );
      }
      await expectDenied(
        c,
        INSERT_SQL,
        args(user, WAKE_TYPE, 'agent-runtime', 'user'),
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        INSERT_SQL,
        args(user, WAKE_TYPE, 'platform-api', 'system'),
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('refuses an insert for another tenant (RLS)', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE runtime_service');
      await expectDenied(
        c,
        INSERT_SQL,
        args(other, WAKE_TYPE, 'agent-runtime', 'system'),
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, WAKE_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });
});
