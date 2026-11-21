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

const MODEL_CALL_FILE = '0167_runtime_model_call_append.sql';

const INSERT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust, payload)
  VALUES ($1, $2, $3, now(), $4, $5, '{}'::jsonb)`;

function args(user: string, type: string, trust: string): unknown[] {
  return [randomUlid(), user, type, 'agent-runtime', trust];
}

describe.skipIf(!dbUrl)('runtime_service step.model_call append (0167, integration)', () => {
  const user = fixture('MC1');
  const other = fixture('MC2');

  it('lets runtime_service append step.model_call for its tenant', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE runtime_service');
      const res = await c.query(INSERT_SQL, args(user, 'step.model_call', 'untrusted'));
      expect(res.rowCount).toBe(1);
    });
  });

  it('still refuses types outside its list and step.model_call at the wrong trust', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE runtime_service');
      for (const type of ['step.other', 'agent.reply', 'message.received']) {
        await expectDenied(c, INSERT_SQL, args(user, type, 'untrusted'), PG_INSUFFICIENT_PRIVILEGE);
      }
      await expectDenied(
        c,
        INSERT_SQL,
        args(user, 'step.model_call', 'system'),
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('refuses a step.model_call insert for another tenant (RLS)', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE runtime_service');
      await expectDenied(
        c,
        INSERT_SQL,
        args(other, 'step.model_call', 'untrusted'),
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MODEL_CALL_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });
});
