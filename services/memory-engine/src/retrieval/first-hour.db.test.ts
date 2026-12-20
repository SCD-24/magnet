import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureUser, runIndexer } from './index-run.js';
import type { IndexRunResult } from './index-run.js';
import {
  asTenant,
  chunksOf,
  hasDb,
  logger,
  openPool,
  queueOf,
  readAs,
  recordingPool,
  seedMemory,
  unique,
  withGuard,
} from './retrieval-harness.js';
import type { Db } from './sources.js';

const DELETE_SQL = 'DELETE FROM memory.memory_item WHERE id = $1';

describe.skipIf(!hasDb)('first hour of a user (requires DATABASE_URL)', () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = openPool();
  });
  afterAll(async () => {
    await pool.end();
  });

  const run = (user: string): Promise<IndexRunResult> =>
    runIndexer(recordingPool(pool, { users: [user] }).pool, { logger });
  const commit = <T>(user: string, fn: (c: Db) => Promise<T>): Promise<T> =>
    withUserContext(pool, user, fn);
  const chunks = (user: string, id?: string) => readAs(pool, user, (c) => chunksOf(c, user, id));
  const queue = (user: string) => readAs(pool, user, (c) => queueOf(c, user));

  it('sweeps, in the next run, a delete that left no tombstone; after the hour nobody is listed', async () => {
    const user = unique();
    await withGuard(pool, [user], async (guard) => {
      const item = await commit(user, (c) => seedMemory(c, user));
      await guard.query('BEGIN');
      await asTenant(guard, user);
      await guard.query(DELETE_SQL, [item]);
      await commit(user, (c) => ensureUser(c, user));
      for (const result of [await run(user), await run(user)]) {
        expect(result).toEqual({ users: 1, failed: 0, skipped: 0 });
      }
      await guard.query('COMMIT');
      expect(await chunks(user, item)).toHaveLength(1);
      expect(await queue(user)).toEqual([]);

      expect(await run(user)).toEqual({ users: 1, failed: 0, skipped: 0 });
      expect(await chunks(user)).toEqual([]);

      await commit(user, (c) =>
        c.query(
          `UPDATE memory.index_state SET enabled_at = now() - interval '61 minutes',
             swept_at = now() WHERE user_id = $1`,
          [user],
        ),
      );
      expect(await queue(user)).toEqual([]);
      expect(await run(user)).toEqual({ users: 0, failed: 0, skipped: 0 });
    });
  });
});
