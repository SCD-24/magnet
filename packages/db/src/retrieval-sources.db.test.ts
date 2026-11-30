import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { MIGRATION_LOCK_KEY, migrationsDir } from './migrate.js';
import {
  A,
  B,
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  inTx,
  lockMigrationDdl,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { seedSubAgent, seedTask } from './__fixtures__/plan.js';

const MIGRATION_SQL = readFileSync(resolve(migrationsDir, '0187_retrieval_sources.sql'), 'utf8');
const WRITER = 'memory_engine_writer';
const READER = 'memory_engine_reader';
const MAX_LOCK_POLLS = 20000;
const STALE_ATTEMPTS = 3;
const SCOPE_SQL = 'SELECT agent_id, sub_agent FROM runtime.retrieval_task_scope($1)';
const STATE_SQL = 'INSERT INTO memory.index_state (user_id) VALUES ($1)';
const QUEUE_SQL = `SELECT source_id, attempts, last_error FROM memory.index_queue
  WHERE user_id = $1 ORDER BY source_id`;
const CHUNK_SQL = `INSERT INTO memory.index_chunk
    (id, user_id, source, source_id, chunk_no, scope, content, trust, source_version, source_at)
  VALUES ($1, $2, $3, $4, $5, 'private', 'c', 'trusted', 'v1', now())`;
const CHUNKS_SQL = `SELECT source || ':' || source_id || ':' || chunk_no AS ref
  FROM memory.index_chunk WHERE user_id = $1 ORDER BY 1`;

/** One source table, written as its real writer role. `insert` takes [id, user], the rest [id]. */
interface Source {
  name: 'memory' | 'turn' | 'skill';
  writer: string;
  /** Turns are deleted only by a room purge, which runs as runtime_owner. */
  deleter: string;
  newId: () => string;
  insert: string;
  /** Turns are never updated. */
  update: string | null;
  remove: string;
}

const MEMORY: Source = {
  name: 'memory',
  writer: WRITER,
  deleter: WRITER,
  newId: randomUlid,
  insert: `INSERT INTO memory.memory_item
      (id, scope, trust, source, content, user_id, kind, confidence, updated_at)
    VALUES ($1, 'team', 'trusted', 'user', 'x', $2, 'fact', 1, now())`,
  update: `UPDATE memory.memory_item SET content = 'y' WHERE id = $1`,
  remove: 'DELETE FROM memory.memory_item WHERE id = $1',
};
const TURN: Source = {
  name: 'turn',
  writer: 'agent_worker_writer',
  deleter: 'runtime_owner',
  newId: randomUlid,
  insert: `INSERT INTO history.interaction_turn (id, user_id, thread_id, role, content)
    VALUES ($1, $2, $2, 'user', 'x')`,
  update: null,
  remove: 'DELETE FROM history.interaction_turn WHERE id = $1',
};
const SKILL: Source = {
  name: 'skill',
  writer: 'platform_api_skills',
  deleter: 'platform_api_skills',
  newId: () => `k-${randomUlid().toLowerCase()}`,
  insert: `INSERT INTO runtime.user_skills (user_id, key, builtin, name, description, instructions)
    VALUES ($2, $1, false, 'n', 'd', 'i')`,
  update: `UPDATE runtime.user_skills SET description = 'e' WHERE key = $1`,
  remove: 'DELETE FROM runtime.user_skills WHERE key = $1',
};
const SOURCES = [MEMORY, TURN, SKILL];

type Row = Record<string, unknown>;

/** Runs `fn` in a rolled-back transaction that takes the migration lock before anything else. */
function tx(fn: (c: pg.Client) => Promise<void>): Promise<void> {
  return inTx(async (c) => {
    await lockMigrationDdl(c);
    await fn(c);
  });
}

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

/** Gives `user` the memory.index_state row that makes them indexed. */
const enable = (c: pg.Client, user: string): Promise<unknown> =>
  run(c, WRITER, user, STATE_SQL, [user]);

/** The queue rows of `user`. */
const queue = async (c: pg.Client, user: string): Promise<Row[]> =>
  (await run(c, WRITER, user, QUEUE_SQL, [user])).rows;

/** The source ids `user` has queued. */
const queued = async (c: pg.Client, user: string): Promise<unknown[]> =>
  (await queue(c, user)).map((r) => r['source_id']);

/** The chunks of `user` as `source:source_id:chunk_no`. */
const chunks = async (c: pg.Client, user: string): Promise<unknown[]> =>
  (await run(c, WRITER, user, CHUNKS_SQL, [user])).rows.map((r) => r['ref']);

/** Stores one chunk of a source of `user`. */
const addChunk = (
  c: pg.Client,
  user: string,
  source: string,
  id: string,
  no = 0,
): Promise<unknown> => run(c, WRITER, user, CHUNK_SQL, [randomUlid(), user, source, id, no]);

/** Inserts, updates (where the source has updates) and deletes one source of `user`. */
async function writeAll(c: pg.Client, s: Source, user: string, id: string): Promise<void> {
  expect((await run(c, s.writer, user, s.insert, [id, user])).rowCount).toBe(1);
  if (s.update) expect((await run(c, s.writer, user, s.update, [id])).rowCount).toBe(1);
  expect((await run(c, s.deleter, user, s.remove, [id])).rowCount).toBe(1);
}

/** How an insert of a row of user A ends under the tenant `tenant`: 'ok' or the SQLSTATE. */
async function insertOutcome(c: pg.Client, s: Source, tenant: string): Promise<string> {
  await c.query('SAVEPOINT outcome');
  try {
    await run(c, s.writer, tenant, s.insert, [s.newId(), A]);
    return 'ok';
  } catch (error) {
    return String((error as { code?: string }).code);
  } finally {
    await c.query('ROLLBACK TO outcome');
  }
}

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

/** Whether the backend `pid` comes to wait for a lock, read through `c`. */
async function waitsForLock(c: pg.Client, pid: number): Promise<boolean> {
  const sql = 'SELECT count(*)::int AS n FROM pg_locks WHERE pid = $1 AND NOT granted';
  for (let i = 0; i < MAX_LOCK_POLLS; i += 1) {
    if (Number((await c.query<{ n: number }>(sql, [pid])).rows[0]?.n) > 0) return true;
  }
  return false;
}

/**
 * Runs `fn` with two connections that commit rows of the fresh user `user`, and removes those rows
 * afterwards. `a` alone holds the migration lock, for its session and before either connection
 * touches a table, until it closes: the two must run at the same time, so `b` cannot hold it too.
 */
async function withPair(
  user: string,
  fn: (a: pg.Client, b: pg.Client) => Promise<void>,
): Promise<void> {
  const a = new pg.Client({ connectionString: dbUrl });
  const b = new pg.Client({ connectionString: dbUrl });
  await Promise.all([a.connect(), b.connect()]);
  try {
    await a.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    await fn(a, b);
  } finally {
    await Promise.all([a.query('ROLLBACK'), b.query('ROLLBACK')]);
    try {
      await committed(a, async () => {
        await run(a, WRITER, user, 'DELETE FROM memory.memory_item WHERE user_id = $1', [user]);
        for (const table of ['index_chunk', 'index_queue', 'index_state']) {
          await run(a, WRITER, user, `DELETE FROM memory.${table} WHERE user_id = $1`, [user]);
        }
      });
    } finally {
      // Closing `a` releases its session lock.
      await Promise.all([a.end(), b.end()]);
    }
  }
}

describe.skipIf(!dbUrl)('0187_retrieval_sources (integration)', () => {
  it('sets the lock timeout first and keeps index_forget to its two statements', () => {
    const statements = MIGRATION_SQL.split('\n').filter((line) => !line.startsWith('--'));
    expect(statements.join('\n').trimStart().startsWith("SET LOCAL lock_timeout = '5s';")).toBe(
      true,
    );
    expect(MIGRATION_SQL.indexOf('SET LOCAL lock_timeout')).toBeLessThan(
      MIGRATION_SQL.indexOf('DROP TRIGGER'),
    );
    // The tombstone, then the chunks: no other statement and no exception handler.
    expect(MIGRATION_SQL).toMatch(
      /index_forget\(\) RETURNS trigger[^$]*\$\$\s*BEGIN\s+INSERT INTO memory\.index_queue[^;]*;\s*DELETE FROM memory\.index_chunk[^;]*;\s*RETURN NULL;\s*END\s*\$\$/,
    );
    const prose = MIGRATION_SQL.replace(/\n-- /g, ' ');
    expect(prose).toContain('never deadlocks with the indexer; it may wait for at most one drain');
    expect(prose).not.toMatch(/never waits/);
  });

  it('re-applies as a no-op', async () => {
    const triggers = `SELECT tgrelid::regclass::text AS t, tgname, tgtype FROM pg_trigger
      WHERE tgname IN ('index_enqueue', 'index_forget') ORDER BY 1, 2`;
    await inTx(async (c) => {
      await reapplyMigrationSql(c, MIGRATION_SQL);
      const before = (await c.query(triggers)).rows;
      // Two per source, plus index_enqueue/index_forget on computer.shared_file (0189).
      expect(before).toHaveLength(SOURCES.length * 2 + 2);
      await reapplyMigrationSql(c, MIGRATION_SQL);
      expect((await c.query(triggers)).rows).toEqual(before);
    });
  });

  it.each(SOURCES)('$name: without a state row every write succeeds and queues nothing', (s) =>
    tx(async (c) => {
      const id = s.newId();
      await run(c, s.writer, A, s.insert, [id, A]);
      if (s.update) expect((await run(c, s.writer, A, s.update, [id])).rowCount).toBe(1);
      await addChunk(c, A, s.name, id);
      expect((await run(c, s.deleter, A, s.remove, [id])).rowCount).toBe(1);
      expect(await queue(c, A)).toEqual([]);
      expect(await chunks(c, A)).toEqual([]);
    }),
  );

  it.each(SOURCES)('$name: with a state row an insert and an update each queue it once', (s) =>
    tx(async (c) => {
      const id = s.newId();
      const fresh = [{ source_id: id, attempts: 0, last_error: null }];
      await enable(c, A);
      await run(c, s.writer, A, s.insert, [id, A]);
      expect(await queue(c, A)).toEqual(fresh);
      if (!s.update) return;
      const stale = `UPDATE memory.index_queue SET attempts = $1, last_error = 'e'`;
      await run(c, WRITER, A, stale, [STALE_ATTEMPTS]);
      await run(c, s.writer, A, s.update, [id]);
      expect(await queue(c, A)).toEqual(fresh);
    }),
  );

  it.each(SOURCES)('$name: a delete leaves one queue row and none of its chunks', (s) =>
    tx(async (c) => {
      const [id, other] = [s.newId(), s.newId()];
      const elsewhere = SOURCES.find((x) => x !== s)!.name;
      await enable(c, A);
      await run(c, s.writer, A, s.insert, [id, A]);
      await run(c, WRITER, A, 'DELETE FROM memory.index_queue');
      await addChunk(c, A, s.name, id);
      await addChunk(c, A, s.name, id, 1);
      await addChunk(c, A, s.name, other);
      await addChunk(c, A, elsewhere, id);
      expect((await run(c, s.deleter, A, s.remove, [id])).rowCount).toBe(1);
      expect(await queued(c, A)).toEqual([id]);
      expect(await chunks(c, A)).toEqual([`${elsewhere}:${id}:0`, `${s.name}:${other}:0`].sort());
    }),
  );

  it.each(SOURCES)("$name: never touches a second user's rows", (s) =>
    tx(async (c) => {
      const id = s.newId();
      const theirs = async (): Promise<unknown[]> => [
        (await run(c, WRITER, B, 'SELECT * FROM memory.index_queue')).rows,
        await chunks(c, B),
      ];
      await enable(c, B);
      await run(
        c,
        WRITER,
        B,
        `INSERT INTO memory.index_queue (user_id, source, source_id, attempts)
         VALUES ($1, $2, $3, $4)`,
        [B, s.name, id, STALE_ATTEMPTS],
      );
      await addChunk(c, B, s.name, id);
      const before = await theirs();
      await enable(c, A);
      await writeAll(c, s, A, id);
      expect(await theirs()).toEqual(before);
      expect(await chunks(c, B)).toEqual([`${s.name}:${id}:0`]);
    }),
  );

  it.each(SOURCES)(
    '$name: an insert under a different or missing app.user_id ends as without a state row',
    (s) =>
      tx(async (c) => {
        const outcomes = async (): Promise<string[]> => [
          await insertOutcome(c, s, B),
          await insertOutcome(c, s, NO_TENANT),
        ];
        const without = await outcomes();
        await enable(c, A);
        expect(await outcomes()).toEqual(without);
        expect(without).toEqual([PG_INSUFFICIENT_PRIVILEGE, PG_INSUFFICIENT_PRIVILEGE]);
        expect(await queue(c, A)).toEqual([]);
      }),
  );

  it('queues the old id too when an update changes the id (a skill key rename)', () =>
    tx(async (c) => {
      const [before, after] = [SKILL.newId(), SKILL.newId()];
      await enable(c, A);
      await run(c, SKILL.writer, A, SKILL.insert, [before, A]);
      await run(c, WRITER, A, 'DELETE FROM memory.index_queue');
      const rename = 'UPDATE runtime.user_skills SET key = $2 WHERE key = $1';
      await run(c, SKILL.writer, A, rename, [before, after]);
      expect(await queued(c, A)).toEqual([before, after].sort());
    }));

  it("answers retrieval_task_scope for the caller's own task only", () =>
    tx(async (c) => {
      const agent = randomUlid();
      const own = await seedTask(c, A, agent);
      const child = await seedSubAgent(c, A, agent);
      const foreign = await seedTask(c, B, randomUlid());
      const scope = async (id: string): Promise<Row[]> =>
        (await run(c, READER, A, SCOPE_SQL, [id])).rows;
      expect(await scope(own)).toEqual([{ agent_id: agent, sub_agent: false }]);
      expect(await scope(child)).toEqual([{ agent_id: agent, sub_agent: true }]);
      expect(await scope(foreign)).toEqual([]);
      expect(await scope(randomUlid())).toEqual([]);
      for (const role of [WRITER, 'platform_api_reader', 'agent_worker_writer']) {
        await run(c, role, A, 'SELECT 1');
        await expectDenied(c, SCOPE_SQL, [own], PG_INSUFFICIENT_PRIVILEGE);
      }
    }));

  it('lets memory_engine_reader read user_skills and, by column only, thread_state', () =>
    tx(async (c) => {
      const key = SKILL.newId();
      await run(c, SKILL.writer, A, SKILL.insert, [key, A]);
      const granted = await c.query(
        `SELECT c.relname FROM pg_class c
          WHERE c.relnamespace = 'runtime'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm')
            AND (has_table_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
              OR has_any_column_privilege($1, c.oid, 'SELECT, INSERT, UPDATE')) ORDER BY 1`,
        [READER],
      );
      expect(granted.rows).toEqual([{ relname: 'thread_state' }, { relname: 'user_skills' }]);
      const read = await run(c, READER, A, 'SELECT key FROM runtime.user_skills WHERE key = $1', [
        key,
      ]);
      expect(read.rows).toEqual([{ key }]);
      expect((await run(c, READER, B, 'SELECT key FROM runtime.user_skills')).rows).toEqual([]);
      for (const sql of [SKILL.remove, SKILL.update!]) {
        await expectDenied(c, sql, [key], PG_INSUFFICIENT_PRIVILEGE);
      }
      await expectDenied(c, 'SELECT 1 FROM runtime.task', [], PG_INSUFFICIENT_PRIVILEGE);
    }));

  it('makes a delete wait for the indexer holding the queue row and drops its chunks', async () => {
    const [user, id] = [randomUlid(), randomUlid()];
    await withPair(user, async (a, b) => {
      await committed(a, async () => {
        await enable(a, user);
        await run(a, MEMORY.writer, user, MEMORY.insert, [id, user]);
      });
      // The indexer holds the queue row and writes a chunk of the source.
      await b.query('BEGIN');
      const hold = `SELECT source_id FROM memory.index_queue WHERE user_id = $1
        FOR UPDATE SKIP LOCKED`;
      expect((await run(b, WRITER, user, hold, [user])).rows).toEqual([{ source_id: id }]);
      await addChunk(b, user, MEMORY.name, id);

      await a.query('BEGIN');
      const pid = (await run(a, MEMORY.deleter, user, 'SELECT pg_backend_pid() AS pid')).rows[0];
      const deleting = Promise.allSettled([a.query(MEMORY.remove, [id])]);
      expect(await waitsForLock(b, Number(pid?.['pid']))).toBe(true);
      await b.query('DELETE FROM memory.index_queue WHERE user_id = $1', [user]);
      await b.query('COMMIT');
      expect((await deleting)[0]).toMatchObject({ status: 'fulfilled', value: { rowCount: 1 } });
      await a.query('COMMIT');

      const after = await committed(a, async () => [await queued(a, user), await chunks(a, user)]);
      expect(after).toEqual([[id], []]);
    });
  });
});
