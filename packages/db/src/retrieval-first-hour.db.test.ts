import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { MIGRATION_LOCK_KEY } from './migrate.js';
import {
  NO_TENANT,
  asTenant,
  dbUrl,
  inTx,
  lockMigrationDdl,
  randomUlid,
} from './__fixtures__/db.js';

const WRITER = 'memory_engine_writer';
const ALL_DONE = '{"memory":"done","turn":"done","skill":"done"}';
const LIST_SQL = 'SELECT user_id FROM memory.list_index_users(100000)';
const MEMORY_SQL = `INSERT INTO memory.memory_item
    (id, scope, trust, source, content, user_id, kind, confidence, updated_at)
  VALUES ($1, 'team', 'trusted', 'user', 'x', $2, 'fact', 1, now())`;
const STATE_SQL = `INSERT INTO memory.index_state (user_id, backfill, swept_at, enabled_at)
  VALUES ($1, $2::jsonb, now(), now() - $3::interval)`;
const CHUNK_SQL = `INSERT INTO memory.index_chunk
    (id, user_id, source, source_id, chunk_no, scope, content, trust, source_version, source_at)
  VALUES ($1, $2, 'memory', $3, 0, 'team', 'c', 'trusted', 'v1', now())`;
const AGED = '61 minutes';

type Row = Record<string, unknown>;

/** Runs one statement as `role` under the tenant `user`. */
async function run(
  c: pg.Client,
  role: string,
  user: string,
  sql: string,
  params: unknown[] = [],
): Promise<pg.QueryResult<Row>> {
  await asTenant(c, user);
  await c.query('RESET ROLE');
  await c.query(`SET LOCAL ROLE ${role}`);
  return c.query<Row>(sql, params);
}

/** The users memory.list_index_users returns, read as the writer with no tenant. */
const listed = async (c: pg.Client): Promise<unknown[]> =>
  (await run(c, WRITER, NO_TENANT, LIST_SQL)).rows.map((r) => r['user_id']);

/** Runs `fn` in a transaction of `c` that takes the migration lock first and is committed. */
async function committed<T>(c: pg.Client, fn: () => Promise<T>): Promise<T> {
  await c.query('BEGIN');
  try {
    await lockMigrationDdl(c);
    const out = await fn();
    await c.query('COMMIT');
    return out;
  } catch (error) {
    await c.query('ROLLBACK');
    throw error;
  }
}

/**
 * Runs `fn` with a guard connection that holds the migration lock for its session and two
 * connections `a` and `b` that commit rows of the fresh user `user`, and removes those rows
 * afterwards. `a` and `b` must run at the same time, so neither takes the lock itself; the guard
 * holds it before either touches a table, until it closes.
 */
async function withPair(
  user: string,
  fn: (a: pg.Client, b: pg.Client, guard: pg.Client) => Promise<void>,
): Promise<void> {
  const clients = [0, 1, 2].map(() => new pg.Client({ connectionString: dbUrl }));
  const [guard, a, b] = clients as [pg.Client, pg.Client, pg.Client];
  await Promise.all(clients.map((c) => c.connect()));
  try {
    await guard.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    await fn(a, b, guard);
  } finally {
    await Promise.all(clients.map((c) => c.query('ROLLBACK')));
    try {
      await committed(guard, async () => {
        for (const table of ['memory_item', 'index_chunk', 'index_queue', 'index_state']) {
          await run(guard, WRITER, user, `DELETE FROM memory.${table} WHERE user_id = $1`, [user]);
        }
      });
    } finally {
      // Closing the guard releases its session lock.
      await Promise.all(clients.map((c) => c.end()));
    }
  }
}

/** Runs `fn` in a transaction of `c` that takes the migration lock first and is rolled back. */
async function rolledBack(c: pg.Client, fn: () => Promise<void>): Promise<void> {
  await c.query('BEGIN');
  try {
    await lockMigrationDdl(c);
    await fn();
  } finally {
    await c.query('ROLLBACK');
  }
}

describe.skipIf(!dbUrl)('memory.list_index_users: the first hour (0189, integration)', () => {
  it('lists a user for the first hour after their state row is created, then not', async () => {
    const [user, item] = [randomUlid(), randomUlid()];
    await withPair(user, async (a, b, guard) => {
      await committed(guard, () => run(guard, WRITER, user, MEMORY_SQL, [item, user]));

      // A deletes the item before the user is indexed: no tombstone, no chunk to remove.
      await a.query('BEGIN');
      expect(
        (await run(a, WRITER, user, 'DELETE FROM memory.memory_item WHERE id = $1', [item]))
          .rowCount,
      ).toBe(1);
      // Meanwhile the indexer enables the user, backfills and sweeps, and chunks the item.
      await b.query('BEGIN');
      await run(b, WRITER, user, STATE_SQL, [user, ALL_DONE, '0 minutes']);
      await run(b, WRITER, user, CHUNK_SQL, [randomUlid(), user, item]);
      await b.query('COMMIT');
      await a.query('COMMIT');

      const after = await committed(guard, async () => [
        (await run(guard, WRITER, user, 'SELECT id FROM memory.memory_item')).rows,
        (await run(guard, WRITER, user, 'SELECT source_id FROM memory.index_chunk')).rows,
        (await run(guard, WRITER, user, 'SELECT source_id FROM memory.index_queue')).rows,
        await listed(guard),
      ]);
      expect(after.slice(0, 3)).toEqual([[], [{ source_id: item }], []]);
      expect(after[3]).toContain(user);

      await rolledBack(guard, async () => {
        const aged = `UPDATE memory.index_state SET enabled_at = now() - $1::interval`;
        await run(guard, WRITER, user, aged, [AGED]);
        expect(await listed(guard)).not.toContain(user);
      });
    });
  });

  it('still lists a user past the first hour while a source is queued with attempts < 5', () =>
    inTx(async (c) => {
      await lockMigrationDdl(c);
      const user = randomUlid();
      await run(c, WRITER, user, STATE_SQL, [user, ALL_DONE, AGED]);
      await run(
        c,
        WRITER,
        user,
        `INSERT INTO memory.index_queue (user_id, source, source_id, attempts)
         VALUES ($1, 'memory', $2, 4)`,
        [user, randomUlid()],
      );
      expect(await listed(c)).toContain(user);
    }));
});
