import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  B,
  NO_TENANT,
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

const MIGRATION_SQL = readFileSync(resolve(migrationsDir, '0186_retrieval_index.sql'), 'utf8');
const PG_CHECK_VIOLATION = '23514';
const WRITER = 'memory_engine_writer';
const READER = 'memory_engine_reader';
const MAX_SOURCE_PATH = 1024;
const TABLES = ['index_chunk', 'index_queue', 'index_state', 'retrieval_setting'] as const;
const LIST_SQL = 'SELECT user_id FROM memory.list_index_users(100000)';

const CHUNK_SQL = `INSERT INTO memory.index_chunk
    (id, user_id, source, source_id, chunk_no, scope, title, content, trust, source_version,
     source_at, embedding, embedding_model, source_path)
  VALUES ($1, $2, $3, $4, $5, $6, 'Quarterly roadmap', 'the lighthouse keeper sleeps', 'trusted',
    'v1', now(), $7::vector, $8, $9)`;
const QUEUE_SQL = `INSERT INTO memory.index_queue (user_id, source, source_id)
  VALUES ($1, 'memory', $2)`;
const STATE_SQL = `INSERT INTO memory.index_state (user_id, backfill, swept_at)
  VALUES ($1, $2::jsonb, $3)`;
const AGED_STATE_SQL = `INSERT INTO memory.index_state (user_id, backfill, swept_at, enabled_at)
  VALUES ($1, $2::jsonb, $3, now() - interval '61 minutes')`;
const SETTING_SQL = 'INSERT INTO memory.retrieval_setting (user_id) VALUES ($1)';
const SETTING_VALUE_SQL =
  'INSERT INTO memory.retrieval_setting (user_id, embeddings) VALUES ($1, $2)';

interface ChunkOptions {
  source?: string;
  sourceId?: string;
  scope?: string;
  embedding?: string | null;
  model?: string | null;
  path?: string | null;
}

/** Parameters of CHUNK_SQL for one chunk of `user`. */
function chunk(user: string, opts: ChunkOptions = {}): unknown[] {
  return [
    randomUlid(),
    user,
    opts.source ?? 'memory',
    opts.sourceId ?? randomUlid(),
    0,
    opts.scope ?? 'private',
    opts.embedding ?? null,
    opts.model ?? null,
    opts.path ?? null,
  ];
}

/** Runs `fn` in a rolled-back transaction that takes the migration lock before anything else. */
function tx(fn: (c: pg.Client) => Promise<void>): Promise<void> {
  return inTx(async (c) => {
    await lockMigrationDdl(c);
    await fn(c);
  });
}

/** Sets the tenant and switches the transaction to `role`. */
async function asRole(c: pg.Client, role: string, user: string): Promise<void> {
  await asTenant(c, user);
  await c.query('RESET ROLE');
  await c.query(`SET LOCAL ROLE ${role}`);
}

/** One row in each of the four tables, owned by `user`. */
async function seedAll(c: pg.Client, user: string): Promise<void> {
  await c.query(CHUNK_SQL, chunk(user));
  await c.query(QUEUE_SQL, [user, randomUlid()]);
  await c.query(STATE_SQL, [user, '{}', null]);
  await c.query(SETTING_SQL, [user]);
}

/** Rows of each table visible to the current role and tenant. */
async function counts(c: pg.Client): Promise<number[]> {
  const out: number[] = [];
  for (const table of TABLES) {
    const res = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM memory.${table}`);
    out.push(res.rows[0]?.n ?? -1);
  }
  return out;
}

/** Columns, policies, indexes, grants and function of the retrieval store, as comparable rows. */
async function catalog(c: pg.Client): Promise<unknown[]> {
  const queries = [
    `SELECT table_name, column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'memory' AND table_name = ANY($1) ORDER BY 1, ordinal_position`,
    `SELECT tablename, policyname, roles::text, cmd, qual, with_check FROM pg_policies
      WHERE schemaname = 'memory' AND tablename = ANY($1) ORDER BY 1, 2`,
    `SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'memory' AND tablename = ANY($1) ORDER BY 1, 2`,
    `SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants
      WHERE table_schema = 'memory' AND table_name = ANY($1) ORDER BY 1, 2, 3`,
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relowner::regrole::text
       FROM pg_class c WHERE c.oid = ANY(SELECT ('memory.' || t)::regclass FROM unnest($1::text[]) t)
      ORDER BY 1`,
    `SELECT p.proacl::text, p.proowner::regrole::text, p.prosrc, p.proconfig::text
       FROM pg_proc p WHERE p.oid = 'memory.list_index_users(integer)'::regprocedure
        AND $1::text[] IS NOT NULL`,
  ];
  const out: unknown[] = [];
  for (const sql of queries) out.push((await c.query(sql, [TABLES])).rows);
  return out;
}

describe.skipIf(!dbUrl)('0186_retrieval_index (integration)', () => {
  it('re-applies as a no-op', async () => {
    await inTx(async (c) => {
      await reapplyMigrationSql(c, MIGRATION_SQL);
      const before = await catalog(c);
      expect(before.every((rows) => (rows as unknown[]).length > 0)).toBe(true);
      await asRole(c, WRITER, A);
      await seedAll(c, A);
      await c.query('RESET ROLE');
      await reapplyMigrationSql(c, MIGRATION_SQL);
      expect(await catalog(c)).toEqual(before);
      await asRole(c, WRITER, A);
      expect(await counts(c)).toEqual([1, 1, 1, 1]);
    });
  });

  it('lets a tenant see and write only their own rows in all four tables', async () => {
    await tx(async (c) => {
      await asRole(c, WRITER, A);
      await seedAll(c, A);
      await asRole(c, WRITER, B);
      expect(await counts(c)).toEqual([0, 0, 0, 0]);
      for (const table of TABLES) {
        expect((await c.query(`DELETE FROM memory.${table}`)).rowCount, table).toBe(0);
      }
      // B's context cannot write a row carrying A's user_id (WITH CHECK).
      const denied: [string, unknown[]][] = [
        [CHUNK_SQL, chunk(A)],
        [QUEUE_SQL, [A, randomUlid()]],
        [STATE_SQL, [fixture('X1'), '{}', null]],
        [SETTING_SQL, [fixture('X1')]],
      ];
      for (const [sql, params] of denied) {
        await expectDenied(c, sql, params, PG_INSUFFICIENT_PRIVILEGE);
      }
      await seedAll(c, B);
      expect(await counts(c)).toEqual([1, 1, 1, 1]);
      await asRole(c, WRITER, A);
      expect(await counts(c)).toEqual([1, 1, 1, 1]);
    });
  });

  it('lets memory_engine_reader read its tenant rows and write nothing', async () => {
    await tx(async (c) => {
      await asRole(c, WRITER, A);
      await seedAll(c, A);
      await asRole(c, READER, A);
      expect(await counts(c)).toEqual([1, 1, 1, 1]);
      const writes: [string, unknown[]][] = [
        [CHUNK_SQL, chunk(A)],
        [QUEUE_SQL, [A, randomUlid()]],
        [STATE_SQL, [A, '{}', null]],
        [SETTING_SQL, [A]],
        ...TABLES.map((t): [string, unknown[]] => [`DELETE FROM memory.${t}`, []]),
        ['UPDATE memory.index_queue SET attempts = attempts + 1', []],
      ];
      for (const [sql, params] of writes) {
        await expectDenied(c, sql, params, PG_INSUFFICIENT_PRIVILEGE);
      }
      await asRole(c, READER, B);
      expect(await counts(c)).toEqual([0, 0, 0, 0]);
    });
  });

  it('matches a word of the title and a word of the content through content_tsv', async () => {
    await tx(async (c) => {
      await asRole(c, WRITER, A);
      await c.query(CHUNK_SQL, chunk(A));
      const hits = async (word: string): Promise<number> => {
        const res = await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM memory.index_chunk
            WHERE content_tsv @@ plainto_tsquery('simple', $1)`,
          [word],
        );
        return res.rows[0]?.n ?? -1;
      };
      expect(await hits('roadmap')).toBe(1);
      expect(await hits('lighthouse')).toBe(1);
      expect(await hits('submarine')).toBe(0);
    });
  });

  it('refuses an unknown source, scope and embeddings value', async () => {
    await tx(async (c) => {
      await asRole(c, WRITER, A);
      const bad: [string, unknown[]][] = [
        [CHUNK_SQL, chunk(A, { source: 'email' })],
        [CHUNK_SQL, chunk(A, { scope: 'public' })],
        [SETTING_VALUE_SQL, [A, 'always']],
      ];
      for (const [sql, params] of bad) await expectDenied(c, sql, params, PG_CHECK_VIOLATION);
    });
  });

  it('stores vectors of different dimensions', async () => {
    await tx(async (c) => {
      await asRole(c, WRITER, A);
      await c.query(CHUNK_SQL, chunk(A, { embedding: '[1,2,3]', model: 'three' }));
      await c.query(CHUNK_SQL, chunk(A, { embedding: '[1,2,3,4,5]', model: 'five' }));
      const res = await c.query<{ embedding_model: string; dims: number }>(
        `SELECT embedding_model, vector_dims(embedding) AS dims FROM memory.index_chunk
          ORDER BY dims`,
      );
      expect(res.rows).toEqual([
        { embedding_model: 'three', dims: 3 },
        { embedding_model: 'five', dims: 5 },
      ]);
    });
  });

  it("reads 'off' for a retrieval_setting row inserted without embeddings", async () => {
    await tx(async (c) => {
      await asRole(c, WRITER, A);
      await c.query(SETTING_SQL, [A]);
      const res = await c.query('SELECT embeddings, version FROM memory.retrieval_setting');
      expect(res.rows).toEqual([{ embeddings: 'off', version: 1 }]);
    });
  });

  it('stores a source_path of 1,024 characters and refuses one of 1,025', async () => {
    await tx(async (c) => {
      await asRole(c, WRITER, A);
      const tooLong = chunk(A, { source: 'file', path: 'p'.repeat(MAX_SOURCE_PATH + 1) });
      await expectDenied(c, CHUNK_SQL, tooLong, PG_CHECK_VIOLATION);
      await c.query(CHUNK_SQL, chunk(A, { source: 'file', path: 'p'.repeat(MAX_SOURCE_PATH) }));
      const res = await c.query<{ n: number }>(
        'SELECT char_length(source_path) AS n FROM memory.index_chunk',
      );
      expect(res.rows).toEqual([{ n: MAX_SOURCE_PATH }]);
    });
  });

  it('has the index on (user_id, embedding_model)', async () => {
    await tx(async (c) => {
      const res = await c.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE schemaname = 'memory' AND tablename = 'index_chunk'`,
      );
      const defs = res.rows.map((r) => r.indexdef);
      expect(defs.some((d) => d.endsWith('(user_id, embedding_model)'))).toBe(true);
      expect(defs.some((d) => d.includes('USING gin (content_tsv)'))).toBe(true);
      expect(defs.some((d) => d.endsWith('(user_id, source, source_at DESC)'))).toBe(true);
    });
  });

  it('lists users with index work across tenants, for the writer only', async () => {
    const [queued, done, fresh, partial, stale] = ['Q1', 'D1', 'F1', 'P1', 'S1'].map(fixture);
    const allDone = '{"memory":"done","turn":"done"}';
    await tx(async (c) => {
      await asRole(c, WRITER, queued!);
      await c.query(QUEUE_SQL, [queued, randomUlid()]);
      await asRole(c, WRITER, done!);
      await c.query(AGED_STATE_SQL, [done, allDone, new Date()]);
      await asRole(c, WRITER, fresh!);
      await c.query(STATE_SQL, [fresh, '{}', new Date()]);
      await asRole(c, WRITER, partial!);
      await c.query(STATE_SQL, [partial, '{"memory":"done","turn":"01ABC"}', new Date()]);
      await asRole(c, WRITER, stale!);
      await c.query(
        `INSERT INTO memory.index_state (user_id, backfill, swept_at)
         VALUES ($1, $2::jsonb, now() - interval '61 minutes')`,
        [stale, allDone],
      );
      await asRole(c, WRITER, NO_TENANT);
      const ids = (await c.query<{ user_id: string }>(LIST_SQL)).rows.map((r) => r.user_id);
      expect(ids).toEqual(expect.arrayContaining([queued, fresh, partial, stale]));
      expect(ids).not.toContain(done);
      expect(ids).toEqual([...ids].sort());
      for (const role of [READER, 'platform_api_reader', 'runtime_service']) {
        await asRole(c, role, NO_TENANT);
        await expectDenied(c, LIST_SQL, [], PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });

  it('lists a user for a queued source only while it has fewer than 5 attempts', async () => {
    const [poisoned, retrying] = ['Z1', 'R1'].map(fixture);
    const allDone = '{"memory":"done","turn":"done"}';
    await tx(async (c) => {
      const seeded: [string | undefined, number][] = [
        [poisoned, 5],
        [retrying, 4],
      ];
      for (const [user, attempts] of seeded) {
        await asRole(c, WRITER, user!);
        await c.query(AGED_STATE_SQL, [user, allDone, new Date()]);
        await c.query(
          `INSERT INTO memory.index_queue (user_id, source, source_id, attempts)
           VALUES ($1, 'memory', $2, $3)`,
          [user, randomUlid(), attempts],
        );
      }
      await asRole(c, WRITER, NO_TENANT);
      const ids = (await c.query<{ user_id: string }>(LIST_SQL)).rows.map((r) => r.user_id);
      expect(ids).toContain(retrying);
      expect(ids).not.toContain(poisoned);
    });
  });
});
