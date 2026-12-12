import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  dbUrl,
  expectDenied,
  PG_INSUFFICIENT_PRIVILEGE,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { asRole, planTx } from './__fixtures__/plan.js';
import { migrationsDir } from './migrate.js';

const MIGRATION = '0333_user_secret_generation_seq.sql';
const SEQUENCE = 'runtime.user_secret_generation_seq';
const NEXT = `SELECT nextval('${SEQUENCE}')::bigint AS n`;
const DAY_MICROS = 86_400_000_000n;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** The last value the sequence handed out or was set to. */
async function lastValue(c: pg.Client): Promise<bigint> {
  const res = await c.query<{ v: string }>(`SELECT last_value::text AS v FROM ${SEQUENCE}`);
  return BigInt(res.rows[0]?.v ?? '0');
}

describe.skipIf(!dbUrl)('user secret generation sequence, migration 0333 (integration)', () => {
  it('re-applies cleanly, and never lowers the sequence', async () => {
    await planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION), 'utf8');
      const before = await lastValue(c);
      await reapplyMigrationSql(c, sql);
      expect(await lastValue(c)).toBeGreaterThanOrEqual(before);
      await c.query(`SELECT setval('${SEQUENCE}', $1)`, [(before + DAY_MICROS * 10n).toString()]);
      await reapplyMigrationSql(c, sql);
      expect(await lastValue(c)).toBe(before + DAY_MICROS * 10n);
    });
  });

  it('seeds above the clock and above every generation the 0331 counters hold', async () => {
    await planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION), 'utf8');
      const before = await lastValue(c);
      const clock = await c.query<{ m: string }>(
        'SELECT (extract(epoch FROM clock_timestamp()) * 1000000)::bigint::text AS m',
      );
      const ahead = BigInt(clock.rows[0]?.m ?? '0') + 365n * DAY_MICROS;
      await c.query(`SELECT setval('${SEQUENCE}', 1, false)`);
      await c.query('ALTER TABLE runtime.user_secret_host_generation NO FORCE ROW LEVEL SECURITY');
      await c.query(
        'INSERT INTO runtime.user_secret_host_generation (user_id, host, generation) VALUES ($1, $2, $3)',
        [A, 'seed.example.com', ahead.toString()],
      );
      await reapplyMigrationSql(c, sql);
      expect(await lastValue(c)).toBeGreaterThanOrEqual(ahead + DAY_MICROS);
      const next = await c.query<{ n: string }>(NEXT);
      expect(BigInt(next.rows[0]?.n ?? '0')).toBeGreaterThan(ahead);
      // A sequence is not rolled back with the transaction; put it back for the other test files.
      await c.query(`SELECT setval('${SEQUENCE}', $1)`, [before.toString()]);
    });
  });

  it('is not undone by a rollback', async () => {
    await planTx(async (c) => {
      await c.query('SAVEPOINT taken');
      const taken = await c.query<{ n: string }>(NEXT);
      await c.query('ROLLBACK TO taken');
      const again = await c.query<{ n: string }>(NEXT);
      expect(BigInt(again.rows[0]?.n ?? '0')).toBeGreaterThan(BigInt(taken.rows[0]?.n ?? '0'));
    });
  });

  it('is capped at the largest number the gateway takes, and does not wrap', async () => {
    // Not exhausted here: a sequence is not rolled back, so draining it would break every other
    // test file that uses it. The definition is what stops it, and nextval raises at the cap.
    await planTx(async (c) => {
      const res = await c.query<{ max: string; cycle: boolean }>(
        `SELECT seqmax::text AS max, seqcycle AS cycle FROM pg_sequence
          WHERE seqrelid = '${SEQUENCE}'::regclass`,
      );
      expect(BigInt(res.rows[0]?.max ?? '0')).toBe(MAX_SAFE);
      expect(res.rows[0]?.cycle).toBe(false);
    });
  });

  it('gives the secrets writer usage and no other service role anything', async () => {
    await planTx(async (c) => {
      await asRole(c, 'platform_api_secrets', A);
      await c.query(NEXT);
      await expectDenied(c, `SELECT setval('${SEQUENCE}', 1)`, [], PG_INSUFFICIENT_PRIVILEGE);
      for (const role of ['agent_worker_secrets', 'runtime_service', 'policy_owner']) {
        await asRole(c, role, A);
        await expectDenied(c, NEXT, [], PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });
});
