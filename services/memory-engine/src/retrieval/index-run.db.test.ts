/**
 * runIndexer over real Postgres. Its transactions are its own (pool, several connections,
 * concurrent runs), so they cannot take the migration lock first: every test holds the migration
 * lock for the session on a guard connection instead (withGuard of retrieval-harness.ts, as
 * withPair of packages/db/src/plan-concurrency.db.test.ts), uses fresh user ids and deletes its
 * committed rows in a finally block. Waiting is done on pg_locks, never on time.
 * Skipped without DATABASE_URL.
 */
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
  transactions,
  unique,
  waitBlocked,
  withGuard,
} from './retrieval-harness.js';
import { seedTurn } from './turn-harness.js';
import type { Db } from './sources.js';

const USER_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('retrieval:' || $1, 0))`;
const DELETE_SQL = 'DELETE FROM memory.memory_item WHERE id = $1';
const UPDATE_SQL = 'UPDATE memory.memory_item SET content = $2 WHERE id = $1';
const ORPHAN_DELETE = 'DELETE FROM memory.index_chunk WHERE id IN';
const SOURCE_READ = /FROM memory\.memory_item\s+WHERE id/;

describe.skipIf(!hasDb)('runIndexer (requires DATABASE_URL)', () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = openPool();
  });
  afterAll(async () => {
    await pool.end();
  });

  /** One run narrowed to `users`. */
  const run = (...users: string[]): Promise<IndexRunResult> =>
    runIndexer(recordingPool(pool, { users }).pool, { logger });
  const commit = <T>(user: string, fn: (c: Db) => Promise<T>): Promise<T> =>
    withUserContext(pool, user, fn);
  const chunks = (user: string, id?: string) => readAs(pool, user, (c) => chunksOf(c, user, id));
  const queue = (user: string) => readAs(pool, user, (c) => queueOf(c, user));

  /** An indexed user with `count` queued memory items. */
  async function queuedUser(user: string, count = 1): Promise<string[]> {
    return commit(user, async (c) => {
      await ensureUser(c, user);
      const ids: string[] = [];
      for (let i = 0; i < count; i += 1)
        ids.push(await seedMemory(c, user, { content: `v1 ${i}` }));
      return ids;
    });
  }

  /** A user whose one memory item is indexed, backfilled and swept, then queued again as `v2`. */
  async function requeuedUser(user: string): Promise<string> {
    const [item] = await queuedUser(user);
    expect(await run(user)).toMatchObject({ failed: 0, skipped: 0 });
    await commit(user, (c) => c.query(UPDATE_SQL, [item, 'v2']));
    return item!;
  }

  /**
   * A user with an orphan chunk and no tombstone: the delete of their one memory item starts
   * before their state row exists and commits after the backfill and the drain have indexed the
   * item. A second item is then queued, so that the next run lists the user.
   */
  async function orphanedUser(guard: Db, user: string): Promise<string> {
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
    await commit(user, (c) => seedMemory(c, user));
    return item;
  }

  /**
   * Runs the indexer for `user` and, once the drain holds the queue row and is about to read the
   * source, sends `sql` on a second connection and waits until that write waits for a lock. The
   * write commits after the run.
   */
  async function raceWrite(
    guard: Db,
    user: string,
    sql: string,
    params: unknown[],
  ): Promise<IndexRunResult> {
    const writer = await pool.connect();
    try {
      const backend = await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await writer.query('BEGIN');
      await asTenant(writer, user);
      let write: Promise<unknown> | undefined;
      const before = async (text: string): Promise<void> => {
        if (write || !SOURCE_READ.test(text)) return;
        write = writer.query(sql, params);
        await waitBlocked(guard, backend.rows[0]!.pid);
      };
      const result = await runIndexer(recordingPool(pool, { users: [user], before }).pool, {
        logger,
      });
      await write;
      await writer.query('COMMIT');
      return result;
    } finally {
      await writer.query('ROLLBACK').catch(() => undefined);
      writer.release();
    }
  }

  it('calls afterUser once per user after that user has no open transaction; a throwing hook does not stop the next user; no hook is fine', async () => {
    const users = [unique(), unique()];
    await withGuard(pool, users, async () => {
      for (const user of users) await queuedUser(user);
      const rec = recordingPool(pool, { users });
      const afterUser = (user: string): Promise<void> => {
        rec.events.push(`hook:${user}:${rec.open()}`);
        return rec.events.filter((e) => e.startsWith('hook:')).length === 1
          ? Promise.reject(new Error('boom'))
          : Promise.resolve();
      };
      expect(await runIndexer(rec.pool, { logger, afterUser })).toEqual({
        users: 2,
        failed: 1,
        skipped: 0,
      });
      for (const user of users) {
        expect(rec.events.filter((e) => e.startsWith(`hook:${user}`))).toEqual([`hook:${user}:0`]);
        const hook = rec.events.indexOf(`hook:${user}:0`);
        expect(rec.events.lastIndexOf(`end:${user}`)).toBeLessThan(hook);
        expect(rec.events.indexOf(`end:${user}`)).toBeGreaterThan(-1);
        expect(await chunks(user)).toHaveLength(1);
      }
      for (const user of users) await commit(user, (c) => seedMemory(c, user));
      expect(await run(...users)).toEqual({ users: 2, failed: 0, skipped: 0 });
    });
  });

  it('runs every statement of a user inside that user context; two users never see each other', async () => {
    const [a, b] = [unique(), unique()];
    await withGuard(pool, [a, b], async () => {
      const mine = new Map<string, string[]>();
      for (const user of [a, b]) {
        const [item] = await queuedUser(user);
        mine.set(user, [item!, await commit(user, (c) => seedTurn(c, user))]);
      }
      const rec = recordingPool(pool, { users: [a, b] });
      expect(await runIndexer(rec.pool, { logger })).toEqual({ users: 2, failed: 0, skipped: 0 });

      const inContext = rec.log.filter((s) => s.ctx !== null);
      expect(inContext.length).toBeGreaterThan(0);
      for (const s of inContext) {
        expect([a, b]).toContain(s.ctx);
        const other = s.ctx === a ? b : a;
        expect(s.values).not.toContain(other);
        expect(mine.get(other)!.some((id) => s.values.includes(id))).toBe(false);
      }
      for (const tx of transactions(rec.log)) {
        expect(new Set(tx.filter((s) => s.ctx !== null).map((s) => s.ctx)).size).toBe(1);
      }
      for (const user of [a, b]) {
        expect((await chunks(user)).map((r) => r.source_id).sort()).toEqual(mine.get(user)!.sort());
        // Without a user filter, row-level security still shows only this user's chunks.
        const all = await readAs(pool, user, (c) =>
          c.query<{ user_id: string }>('SELECT DISTINCT user_id FROM memory.index_chunk'),
        );
        expect(all.rows).toEqual([{ user_id: user }]);
      }
    });
  });

  it('drains in transactions of at most 20 items, each starting with lock_timeout and the try-lock', async () => {
    const user = unique();
    const items = 45;
    await withGuard(pool, [user], async () => {
      await queuedUser(user, items);
      const rec = recordingPool(pool, { users: [user] });
      expect(await runIndexer(rec.pool, { logger })).toMatchObject({ failed: 0, skipped: 0 });

      const all = transactions(rec.log);
      const held = all.map((tx) => tx.filter((s) => s.text.includes('SKIP LOCKED')).length);
      // Three drain batches, the ENQUEUE transaction, the FIRST HOUR transaction.
      expect(held).toEqual([20, 20, 5, 0, 0]);
      for (const tx of all) {
        expect(tx[0]!.text).toBe('BEGIN');
        expect(tx[2]!.text).toBe("SET LOCAL lock_timeout = '500ms'");
        expect(tx[3]!.text).toContain("pg_try_advisory_xact_lock(hashtextextended('retrieval:'");
        expect(tx.at(-1)!.text).toBe('COMMIT');
      }
      const first = (await chunks(user)).map((r) => r.id);
      expect(first).toHaveLength(items);
      // The backfill step of that run queued the same rows again: the next run drains them and,
      // their sources being unchanged, rewrites nothing.
      expect(await queue(user)).toHaveLength(items);
      expect(await run(user)).toMatchObject({ failed: 0 });
      expect((await chunks(user)).map((r) => r.id)).toEqual(first);
      expect(await queue(user)).toEqual([]);
    });
  });

  it('two concurrent runs on one user do not deadlock and produce one set of chunks', async () => {
    const user = unique();
    const items = 30;
    await withGuard(pool, [user], async () => {
      const ids = await queuedUser(user, items);
      const results = await Promise.all([run(user), run(user)]);
      expect(results.map((r) => r.failed)).toEqual([0, 0]);
      // Whichever run kept the try-lock drained the queue; a run that lost it skipped the user.
      expect((await chunks(user)).map((r) => r.source_id).sort()).toEqual([...ids].sort());
      expect(await run(user)).toMatchObject({ failed: 0 });
      expect(await chunks(user)).toHaveLength(items);
      expect(await queue(user)).toEqual([]);
    });
  });

  it('skips a user whose advisory lock another run holds, without a failure or the hook', async () => {
    const user = unique();
    await withGuard(pool, [user], async (guard) => {
      await queuedUser(user);
      const hooked: string[] = [];
      const afterUser = (id: string): Promise<void> => {
        hooked.push(id);
        return Promise.resolve();
      };
      await guard.query('BEGIN');
      await guard.query(USER_LOCK_SQL, [user]);
      const scoped = recordingPool(pool, { users: [user] }).pool;
      expect(await runIndexer(scoped, { logger, afterUser })).toEqual({
        users: 1,
        failed: 0,
        skipped: 1,
      });
      expect(hooked).toEqual([]);
      expect(await chunks(user)).toEqual([]);
      await guard.query('ROLLBACK');
      expect(await run(user)).toEqual({ users: 1, failed: 0, skipped: 0 });
      expect(await chunks(user)).toHaveLength(1);
    });
  });

  it('skips a queue row another transaction holds and indexes it in the next run', async () => {
    const user = unique();
    await withGuard(pool, [user], async (guard) => {
      const [item] = await queuedUser(user);
      await guard.query('BEGIN');
      await asTenant(guard, user);
      await guard.query('SELECT 1 FROM memory.index_queue WHERE user_id = $1 FOR UPDATE', [user]);
      expect(await run(user)).toEqual({ users: 1, failed: 0, skipped: 0 });
      expect(await chunks(user)).toEqual([]);
      await guard.query('ROLLBACK');
      expect(await queue(user)).toMatchObject([{ source_id: item, attempts: 0 }]);
      expect(await run(user)).toMatchObject({ failed: 0 });
      expect(await chunks(user, item)).toHaveLength(1);
    });
  });

  it('a source delete that waits for the indexer leaves no chunk of that source', async () => {
    const user = unique();
    await withGuard(pool, [user], async (guard) => {
      const item = await requeuedUser(user);
      expect(await raceWrite(guard, user, DELETE_SQL, [item])).toMatchObject({ failed: 0 });
      expect(await chunks(user)).toEqual([]);
      // The delete left its tombstone; the next run removes it.
      expect(await queue(user)).toMatchObject([{ source_id: item }]);
      expect(await run(user)).toMatchObject({ failed: 0 });
      expect(await chunks(user)).toEqual([]);
      expect(await queue(user)).toEqual([]);
    });
  });

  it('an indexer that meets a source delete in progress does not wait and leaves no chunk', async () => {
    const user = unique();
    await withGuard(pool, [user], async (guard) => {
      const item = await requeuedUser(user);
      await guard.query('BEGIN');
      await asTenant(guard, user);
      await guard.query(DELETE_SQL, [item]);
      expect(await run(user)).toEqual({ users: 1, failed: 0, skipped: 0 });
      await guard.query('COMMIT');
      expect(await chunks(user)).toEqual([]);
      expect(await run(user)).toMatchObject({ failed: 0 });
      expect(await chunks(user)).toEqual([]);
      expect(await queue(user)).toEqual([]);
    });
  });

  it('a row queued again during the run stays queued', async () => {
    const user = unique();
    await withGuard(pool, [user], async (guard) => {
      const item = await requeuedUser(user);
      expect(await raceWrite(guard, user, UPDATE_SQL, [item, 'v3'])).toMatchObject({ failed: 0 });
      expect(await chunks(user)).toMatchObject([{ content: 'v2' }]);
      expect(await queue(user)).toMatchObject([{ source_id: item, attempts: 0 }]);
      expect(await run(user)).toMatchObject({ failed: 0 });
      expect(await chunks(user)).toMatchObject([{ content: 'v3' }]);
      expect(await queue(user)).toEqual([]);
    });
  });

  it('leaves no chunk when a delete with no queue row stays open across backfill and drain', async () => {
    const user = unique();
    await withGuard(pool, [user], async (guard) => {
      // Written before the user was indexed: no queue row, and the backfill has not reached it.
      const item = await commit(user, (c) => seedMemory(c, user));
      await commit(user, (c) => ensureUser(c, user));
      expect(await queue(user)).toEqual([]);
      await guard.query('BEGIN');
      await asTenant(guard, user);
      await guard.query(DELETE_SQL, [item]);

      // The delete holds its uncommitted tombstone. The backfill must not queue the source on
      // its own: it waits for the tombstone and gives up at lock_timeout, so no drain indexes it.
      const open = [await run(user), await run(user)];
      await guard.query('COMMIT');
      expect(await chunks(user)).toEqual([]);
      expect(open.map((r) => r.failed)).toEqual([1, 1]);

      expect(await queue(user)).toMatchObject([{ source_id: item }]);
      expect(await run(user)).toEqual({ users: 1, failed: 0, skipped: 0 });
      expect(await chunks(user)).toEqual([]);
      expect(await queue(user)).toEqual([]);
    });
  });

  it('removes, in the next run, the chunks of a source whose delete began before the state row and left no tombstone; only for the users of that run', async () => {
    const [a, b] = [unique(), unique()];
    await withGuard(pool, [a, b], async (guard) => {
      const lost = new Map<string, string>();
      for (const user of [a, b]) lost.set(user, await orphanedUser(guard, user));

      const rec = recordingPool(pool, { users: [a] });
      expect(await runIndexer(rec.pool, { logger })).toEqual({ users: 1, failed: 0, skipped: 0 });
      expect(await chunks(a, lost.get(a))).toEqual([]);
      expect(await chunks(a)).toHaveLength(1);
      expect(await chunks(b, lost.get(b))).toHaveLength(1);
      const deletes = rec.log.filter((s) => s.text.includes(ORPHAN_DELETE));
      expect(deletes.length).toBeGreaterThan(0);
      for (const s of deletes) expect([s.ctx, s.values[0]]).toEqual([a, a]);
      const last = transactions(rec.log).at(-1)!;
      expect(last[2]!.text).toBe("SET LOCAL lock_timeout = '500ms'");
      expect(last[3]!.text).toContain('pg_try_advisory_xact_lock');
      expect(last.some((s) => s.text.includes(ORPHAN_DELETE))).toBe(true);

      expect(await run(b)).toEqual({ users: 1, failed: 0, skipped: 0 });
      expect(await chunks(b, lost.get(b))).toEqual([]);
    });
  });

  it('leaves the orphan chunks of a user whose state row is older than one hour to the hourly sweep', async () => {
    const user = unique();
    const age = (column: string): Promise<unknown> =>
      commit(user, (c) =>
        c.query(
          `UPDATE memory.index_state SET ${column} = now() - interval '61 minutes'
           WHERE user_id = $1`,
          [user],
        ),
      );
    await withGuard(pool, [user], async (guard) => {
      const lost = await orphanedUser(guard, user);
      await age('enabled_at');
      const rec = recordingPool(pool, { users: [user] });
      expect(await runIndexer(rec.pool, { logger })).toEqual({ users: 1, failed: 0, skipped: 0 });
      expect(rec.log.filter((s) => s.text.includes(ORPHAN_DELETE))).toEqual([]);
      expect(await chunks(user, lost)).toHaveLength(1);

      await age('swept_at');
      expect(await run(user)).toEqual({ users: 1, failed: 0, skipped: 0 });
      expect(await chunks(user, lost)).toEqual([]);
    });
  });
});
