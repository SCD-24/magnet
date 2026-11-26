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

const EXPIRED_FILE = '0241_runtime_appends_question_expired.sql';

const INSERT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust, payload)
  VALUES ($1, $2, $3, now(), $4, $5, $6::jsonb)`;

function args(user: string, source: string, trust: string, questionId = randomUlid()): unknown[] {
  const payload = JSON.stringify({ id: questionId, threadId: randomUlid() });
  return [randomUlid(), user, 'question.expired', source, trust, payload];
}

describe.skipIf(!dbUrl)('runtime_service question.expired append (0241, integration)', () => {
  const user = fixture('QE1');
  const other = fixture('QE2');

  it('lets runtime_service append question.expired for its tenant', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE runtime_service');
      const res = await c.query(INSERT_SQL, args(user, 'agent-runtime', 'system'));
      expect(res.rowCount).toBe(1);
    });
  });

  it('refuses a wrong trust, a wrong source and another tenant', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE runtime_service');
      const denied = [
        args(user, 'agent-runtime', 'user'),
        args(user, 'agent-runtime', 'untrusted'),
        args(user, 'platform-api', 'system'),
        args(other, 'agent-runtime', 'system'),
      ];
      for (const row of denied) {
        await expectDenied(c, INSERT_SQL, row, PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });

  it('still refuses the question types runtime_service never writes', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE runtime_service');
      for (const type of ['question.asked', 'question.answered']) {
        const row = args(user, 'agent-runtime', 'system');
        row[2] = type;
        await expectDenied(c, INSERT_SQL, row, PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });

  it('keeps one question.expired per question and user', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      const questionId = randomUlid();
      const sql = `${INSERT_SQL} ON CONFLICT DO NOTHING`;
      const first = await c.query(sql, args(user, 'agent-runtime', 'system', questionId));
      const again = await c.query(sql, args(user, 'agent-runtime', 'system', questionId));
      expect([first.rowCount, again.rowCount]).toEqual([1, 0]);
    });
  });

  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, EXPIRED_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });
});
