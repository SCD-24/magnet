/**
 * The write generation over real Postgres (migration 0333, #127): it comes from a sequence, so a
 * rolled-back transaction and a database clock that reads below what was handed out before do not
 * bring a number back.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a `_test` database); skipped cleanly without it.
 */
import { createPool, migrate } from '@magnet/db';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hostGeneration } from './secrets-store.js';

const databaseUrl = process.env.DATABASE_URL;
const SEQUENCE = 'runtime.user_secret_generation_seq';
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

describe.skipIf(databaseUrl === undefined)('hostGeneration (requires DATABASE_URL)', () => {
  let pool: pg.Pool;
  /** One generation taken as the secrets writer, in a transaction that commits or rolls back. */
  async function take(commit: boolean): Promise<bigint> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE platform_api_secrets');
      const generation = await hostGeneration(client);
      await client.query(commit ? 'COMMIT' : 'ROLLBACK');
      return generation;
    } catch (error) {
      await client.query('ROLLBACK'); // a failed take must not leave an aborted transaction in the pool
      throw error;
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    pool = createPool(databaseUrl ?? '');
  });
  afterAll(async () => {
    await pool.end();
  });

  it('rises with every write', async () => {
    const a = await take(true);
    const b = await take(true);
    expect(b).toBeGreaterThan(a);
  });

  it('is seeded above the database clock in microseconds', async () => {
    const { rows } = await pool.query<{ micros: string }>(
      'SELECT (extract(epoch FROM clock_timestamp()) * 1000000)::bigint AS micros',
    );
    expect(await take(true)).toBeGreaterThan(BigInt(rows[0]?.micros ?? '0'));
  });

  it('is not handed out again after the transaction that took it rolled back', async () => {
    const lost = await take(false);
    const next = await take(true);
    expect(next).toBeGreaterThan(lost);
  });

  it('keeps rising after a rollback and a clock that stepped back (#127)', async () => {
    // The timed-out write took `lost` and rolled back. The clock then steps back: modelled by
    // moving the sequence a year ahead of it and a rolled-back take, as the clock reads below both.
    const lost = await take(false);
    const year = 31_557_600_000_000n;
    await pool.query('SELECT setval($1, $2)', [SEQUENCE, (lost + year).toString()]);
    const revoke = await take(true);
    expect(revoke).toBeGreaterThan(lost);
    expect(await take(true)).toBeGreaterThan(revoke);
  });

  it('stops at the largest number the gateway takes instead of going above it', async () => {
    const before = await pool.query<{ last_value: string }>(`SELECT last_value FROM ${SEQUENCE}`);
    try {
      await pool.query('SELECT setval($1, $2)', [SEQUENCE, MAX_SAFE.toString()]);
      await expect(take(true)).rejects.toMatchObject({ code: '2200H' });
    } finally {
      await pool.query('SELECT setval($1, $2)', [SEQUENCE, before.rows[0]?.last_value ?? '1']);
    }
  });
});
