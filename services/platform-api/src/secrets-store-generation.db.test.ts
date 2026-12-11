/**
 * The write generation of a host over real Postgres (migration 0331): it never goes down, even
 * when the database clock reads below what was handed out before (#123 F2b), and it is per host.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a `_test` database); skipped cleanly without it.
 */
import { createPool, migrate, withUserContext } from '@magnet/db';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hostGeneration } from './secrets-store.js';

const databaseUrl = process.env.DATABASE_URL;
const MICROS_PER_YEAR = 31_557_600_000_000n;

describe.skipIf(databaseUrl === undefined)('hostGeneration (requires DATABASE_URL)', () => {
  const user = ulid();
  const other = ulid();
  let pool: pg.Pool;
  const next = (u: string, host: string): Promise<bigint> =>
    withUserContext(pool, u, (c) => hostGeneration(c, { user_id: u, host }));
  /** Plants a counter as if an earlier write had been handed `generation`. */
  const plant = (u: string, host: string, generation: bigint): Promise<unknown> =>
    withUserContext(pool, u, (c) =>
      c.query(
        'INSERT INTO runtime.user_secret_host_generation (user_id, host, generation) VALUES ($1, $2, $3)',
        [u, host, generation.toString()],
      ),
    );

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    pool = createPool(databaseUrl ?? '');
  });
  afterAll(async () => {
    await pool.end();
  });

  it('rises with every write of a host', async () => {
    const a = await next(user, 'rises.example.com');
    const b = await next(user, 'rises.example.com');
    const c = await next(user, 'rises.example.com');
    expect(b).toBeGreaterThan(a);
    expect(c).toBeGreaterThan(b);
  });

  it('keeps rising after the clock stepped back: the next one is the last plus one', async () => {
    // The database clock reads about now; a generation a year ahead stands for a clock that has
    // since stepped back by that much.
    const ahead = BigInt(Date.now()) * 1000n + MICROS_PER_YEAR;
    await plant(user, 'jump.example.com', ahead);
    expect(await next(user, 'jump.example.com')).toBe(ahead + 1n);
    expect(await next(user, 'jump.example.com')).toBe(ahead + 2n);
  });

  it('counts each host and each user on its own', async () => {
    const ahead = BigInt(Date.now()) * 1000n + MICROS_PER_YEAR;
    await plant(user, 'own.example.com', ahead);
    expect(await next(user, 'other-host.example.com')).toBeLessThan(ahead);
    expect(await next(other, 'own.example.com')).toBeLessThan(ahead);
  });
});
