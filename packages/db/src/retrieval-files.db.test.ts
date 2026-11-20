import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  lockMigrationDdl,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const MIGRATION_SQL = readFileSync(resolve(migrationsDir, '0189_retrieval_files_pins.sql'), 'utf8');
const PG_CHECK_VIOLATION = '23514';
const WRITER = 'memory_engine_writer';
const READER = 'memory_engine_reader';
const STALE_ATTEMPTS = 3;
const MAX_PIN_CHARS = 24000;
const SHA = 'a'.repeat(64);
const OTHER_SHA = 'b'.repeat(64);

const FILE_SQL = `INSERT INTO computer.shared_file
    (id, user_id, path, object_key, size_bytes, sha256, updated_by)
  VALUES ($1, $2, $3, 'k', 1, $4, 'test')`;
const CONTENT_SQL = 'UPDATE computer.shared_file SET sha256 = $2 WHERE id = $1';
const MOVE_SQL = 'UPDATE computer.shared_file SET path = $2 WHERE id = $1';
const DELETE_SQL = 'DELETE FROM computer.shared_file WHERE id = $1';
const STATE_SQL = 'INSERT INTO memory.index_state (user_id) VALUES ($1)';
const QUEUE_SQL = `SELECT source, source_id, attempts FROM memory.index_queue
  WHERE user_id = $1 ORDER BY source_id`;
const CHUNK_SQL = `INSERT INTO memory.index_chunk
    (id, user_id, source, source_id, chunk_no, scope, content, trust, source_version, source_at,
     source_path, file_sha256)
  VALUES ($1, $2, 'file', $3, $4, 'shared', 'c', 'untrusted', 'v1', now(), 'docs/a.txt', $5)`;
const CHUNKS_SQL = `SELECT source_id || ':' || chunk_no AS ref FROM memory.index_chunk
  WHERE user_id = $1 ORDER BY 1`;
const PIN_SQL = `INSERT INTO memory.agent_pin (id, user_id, agent_id, title, content, chars)
  VALUES ($1, $2, $3, 't', $4, char_length($4))`;
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const SETTINGS_SQL = 'INSERT INTO computer.agent_settings (user_id, agent_id) VALUES ($1, $2)';

/** One real writer of shared files and a path it may write; computer_service is kept out of uploads/. */
interface FileWriter {
  role: string;
  path: string;
  moved: string;
}

const WRITERS: FileWriter[] = [
  { role: 'platform_api_files', path: 'uploads/T1/a.txt', moved: 'uploads/T1/b.txt' },
  { role: 'computer_service', path: 'docs/a.txt', moved: 'agents/X1/a.txt' },
];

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

/** The chunks of `user` as `source_id:chunk_no`. */
const chunks = async (c: pg.Client, user: string): Promise<unknown[]> =>
  (await run(c, WRITER, user, CHUNKS_SQL, [user])).rows.map((r) => r['ref']);

/** Stores one `file` chunk of the file `id` of `user`. */
const addChunk = (c: pg.Client, user: string, id: string, no = 0): Promise<unknown> =>
  run(c, WRITER, user, CHUNK_SQL, [randomUlid(), user, id, no, SHA]);

/** Marks every queue row of `user` as tried, so a fresh queueing shows as attempts 0. */
const age = (c: pg.Client, user: string): Promise<unknown> =>
  run(c, WRITER, user, 'UPDATE memory.index_queue SET attempts = $1', [STALE_ATTEMPTS]);

/** Inserts, changes, moves and deletes one file of `user` as `w.role`; every write hits one row. */
async function writeAll(c: pg.Client, w: FileWriter, user: string, id: string): Promise<void> {
  expect((await run(c, w.role, user, FILE_SQL, [id, user, w.path, SHA])).rowCount).toBe(1);
  expect((await run(c, w.role, user, CONTENT_SQL, [id, OTHER_SHA])).rowCount).toBe(1);
  expect((await run(c, w.role, user, MOVE_SQL, [id, w.moved])).rowCount).toBe(1);
  expect((await run(c, w.role, user, DELETE_SQL, [id])).rowCount).toBe(1);
}

/** Triggers, columns, policies, grants and the listing function this migration defines. */
async function catalog(c: pg.Client): Promise<unknown[]> {
  const queries = [
    `SELECT tgname, tgtype, tgfoid::regproc::text, tgattr::text, encode(tgargs, 'escape')
       FROM pg_trigger WHERE tgrelid = 'computer.shared_file'::regclass ORDER BY 1`,
    `SELECT table_name, column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'memory' AND table_name IN ('index_chunk', 'agent_pin') ORDER BY 1, 2`,
    `SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conrelid IN ('memory.index_chunk'::regclass, 'memory.agent_pin'::regclass) ORDER BY 1`,
    `SELECT policyname, roles::text, cmd, qual, with_check FROM pg_policies
      WHERE schemaname = 'memory' AND tablename = 'agent_pin' ORDER BY 1`,
    `SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'memory' AND tablename = 'agent_pin' ORDER BY 1`,
    `SELECT table_schema, table_name, grantee, privilege_type
       FROM information_schema.role_table_grants
      WHERE (table_schema, table_name) IN (('memory', 'agent_pin'), ('computer', 'shared_file'),
        ('computer', 'agent_settings')) ORDER BY 1, 2, 3, 4`,
    `SELECT c.relrowsecurity, c.relforcerowsecurity, c.relowner::regrole::text
       FROM pg_class c WHERE c.oid = 'memory.agent_pin'::regclass`,
    `SELECT p.proacl::text, p.proowner::regrole::text, p.prosrc, p.proconfig::text
       FROM pg_proc p WHERE p.oid IN ('memory.list_index_users(integer)'::regprocedure,
        'computer.task_source_attachments(text, text)'::regprocedure) ORDER BY 1`,
  ];
  const out: unknown[] = [];
  for (const sql of queries) out.push((await c.query(sql)).rows);
  return out;
}

describe.skipIf(!dbUrl)('0189_retrieval_files_pins (integration)', () => {
  it('sets the lock timeout before the first ALTER TABLE, CREATE TRIGGER or DROP TRIGGER', () => {
    const at = MIGRATION_SQL.indexOf("SET LOCAL lock_timeout = '5s';");
    expect(at).toBeGreaterThan(-1);
    for (const ddl of ['ALTER TABLE', 'CREATE TRIGGER', 'DROP TRIGGER']) {
      expect(MIGRATION_SQL.indexOf(ddl), ddl).toBeGreaterThan(at);
    }
    const statements = MIGRATION_SQL.split('\n').filter((line) => !line.startsWith('--'));
    expect(statements.join('\n').trimStart().startsWith("SET LOCAL lock_timeout = '5s';")).toBe(
      true,
    );
  });

  it('re-applies as a no-op, function included', async () => {
    await inTx(async (c) => {
      await reapplyMigrationSql(c, MIGRATION_SQL);
      const before = await catalog(c);
      expect(before.every((rows) => (rows as unknown[]).length > 0)).toBe(true);
      await reapplyMigrationSql(c, MIGRATION_SQL);
      expect(await catalog(c)).toEqual(before);
    });
  });

  it.each(WRITERS)('$role: without a state row every file write succeeds and queues nothing', (w) =>
    tx(async (c) => {
      await writeAll(c, w, A, randomUlid());
      expect(await queue(c, A)).toEqual([]);
    }),
  );

  it.each(WRITERS)('$role: an insert, a content change and a move each queue the file once', (w) =>
    tx(async (c) => {
      const id = randomUlid();
      const fresh = [{ source: 'file', source_id: id, attempts: 0 }];
      await enable(c, A);
      await run(c, w.role, A, FILE_SQL, [id, A, w.path, SHA]);
      expect(await queue(c, A)).toEqual(fresh);
      await age(c, A);
      await run(c, w.role, A, CONTENT_SQL, [id, OTHER_SHA]);
      expect(await queue(c, A)).toEqual(fresh);
      await age(c, A);
      await run(c, w.role, A, MOVE_SQL, [id, w.moved]);
      expect(await queue(c, A)).toEqual(fresh);
    }),
  );

  it.each(WRITERS)('$role: a delete leaves one queue row and none of its chunks', (w) =>
    tx(async (c) => {
      const [id, other] = [randomUlid(), randomUlid()];
      await enable(c, A);
      await run(c, w.role, A, FILE_SQL, [id, A, w.path, SHA]);
      await run(c, w.role, A, FILE_SQL, [other, A, w.moved, SHA]);
      await run(c, WRITER, A, 'DELETE FROM memory.index_queue');
      await addChunk(c, A, id);
      await addChunk(c, A, id, 1);
      await addChunk(c, A, other);
      expect((await run(c, w.role, A, DELETE_SQL, [id])).rowCount).toBe(1);
      expect(await queue(c, A)).toEqual([{ source: 'file', source_id: id, attempts: 0 }]);
      expect(await chunks(c, A)).toEqual([`${other}:0`]);
    }),
  );

  it.each(WRITERS)("$role: never touches a second user's rows", (w) =>
    tx(async (c) => {
      const id = randomUlid();
      const theirs = async (): Promise<unknown[]> => [await queue(c, B), await chunks(c, B)];
      await enable(c, B);
      await run(
        c,
        WRITER,
        B,
        `INSERT INTO memory.index_queue (user_id, source, source_id, attempts)
         VALUES ($1, 'file', $2, $3)`,
        [B, id, STALE_ATTEMPTS],
      );
      await addChunk(c, B, id);
      const before = await theirs();
      await enable(c, A);
      await writeAll(c, w, A, id);
      expect(await theirs()).toEqual(before);
      expect(await chunks(c, B)).toEqual([`${id}:0`]);
    }),
  );

  it("lets memory_engine_reader read the current user's file rows and agent settings only", () =>
    tx(async (c) => {
      const agents = { [A]: fixture('A1'), [B]: fixture('B1') };
      for (const user of [A, B]) {
        await c.query('RESET ROLE');
        await asTenant(c, user);
        await c.query(USER_SQL, [user, `rf-${user}`]);
        await c.query(AGENT_SQL, [agents[user], user]);
        await c.query(SETTINGS_SQL, [user, agents[user]]);
        await run(c, 'computer_service', user, FILE_SQL, [randomUlid(), user, 'docs/a.txt', SHA]);
      }
      const files = await run(c, READER, A, 'SELECT user_id FROM computer.shared_file');
      expect(files.rows).toEqual([{ user_id: A }]);
      const settings = await run(c, READER, A, 'SELECT agent_id FROM computer.agent_settings');
      expect(settings.rows).toEqual([{ agent_id: agents[A] }]);
      const writes: [string, unknown[]][] = [
        [FILE_SQL, [randomUlid(), A, 'docs/b.txt', SHA]],
        ['UPDATE computer.shared_file SET sha256 = $1', [OTHER_SHA]],
        ['DELETE FROM computer.shared_file', []],
        [SETTINGS_SQL, [A, agents[A]]],
        ['UPDATE computer.agent_settings SET isolated = true', []],
        ['DELETE FROM computer.agent_settings', []],
      ];
      for (const [sql, params] of writes) {
        await expectDenied(c, sql, params, PG_INSUFFICIENT_PRIVILEGE);
      }
      const attachments = 'SELECT computer.task_source_attachments($1, $2) AS refs';
      const refs = await run(c, READER, A, attachments, [randomUlid(), agents[A]]);
      expect(refs.rows).toEqual([{ refs: null }]);
    }));

  it('grants memory_engine_reader no write on any table of schema computer', () =>
    tx(async (c) => {
      const granted = await c.query(
        `SELECT c.relname FROM pg_class c
          WHERE c.relnamespace = 'computer'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm')
            AND has_table_privilege($1, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE')`,
        [READER],
      );
      expect(granted.rows).toEqual([]);
    }));

  it('keeps memory.agent_pin rows to their user and refuses empty and oversized content', () =>
    tx(async (c) => {
      const agent = randomUlid();
      await run(c, WRITER, A, PIN_SQL, [randomUlid(), A, agent, 'x'.repeat(MAX_PIN_CHARS)]);
      await run(c, WRITER, B, PIN_SQL, [randomUlid(), B, agent, 'y']);
      const pins = 'SELECT user_id, chars, trusted FROM memory.agent_pin';
      expect((await run(c, READER, A, pins)).rows).toEqual([
        { user_id: A, chars: MAX_PIN_CHARS, trusted: false },
      ]);
      expect((await run(c, WRITER, B, pins)).rows).toEqual([
        { user_id: B, chars: 1, trusted: false },
      ]);
      await expectDenied(c, PIN_SQL, [randomUlid(), A, agent, 'z'], PG_INSUFFICIENT_PRIVILEGE);
      await run(c, WRITER, B, 'SELECT 1');
      expect((await c.query('DELETE FROM memory.agent_pin WHERE user_id = $1', [A])).rowCount).toBe(
        0,
      );
      for (const content of ['', 'x'.repeat(MAX_PIN_CHARS + 1)]) {
        await expectDenied(c, PIN_SQL, [randomUlid(), B, agent, content], PG_CHECK_VIOLATION);
      }
    }));

  it('refuses a file_sha256 that is not 64 hex characters and accepts NULL', () =>
    tx(async (c) => {
      const id = randomUlid();
      await run(c, WRITER, A, 'SELECT 1');
      for (const bad of ['xyz', 'A'.repeat(64), `${SHA}0`]) {
        await expectDenied(c, CHUNK_SQL, [randomUlid(), A, id, 0, bad], PG_CHECK_VIOLATION);
      }
      await run(c, WRITER, A, CHUNK_SQL, [randomUlid(), A, id, 0, null]);
      await run(c, WRITER, A, CHUNK_SQL, [randomUlid(), A, id, 1, SHA]);
      const res = await run(c, WRITER, A, 'SELECT file_sha256 FROM memory.index_chunk ORDER BY 1');
      expect(res.rows).toEqual([{ file_sha256: SHA }, { file_sha256: null }]);
    }));
});
