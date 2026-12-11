import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  A,
  B,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  PG_CHECK_VIOLATION,
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { migrate, migrationsDir } from './migrate.js';

const MIGRATION = '0329_secret_exec_end.sql';
const TASK = fixture('T1');
const MARK = 'INSERT INTO runtime.secret_exec_end (user_id, task_id, exec_id) VALUES ($1, $2, $3)';

describe.skipIf(!dbUrl)('secret exec end marker, migration 0329 (integration)', () => {
  let c: pg.Client;

  beforeAll(async () => {
    await migrate(dbUrl);
    c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
  });

  afterAll(async () => {
    await c.end();
  });

  it('lets the Guard record an exec end once, and read it back', async () => {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE policy_owner');
      await c.query(MARK, [A, TASK, 'exec-1']);
      await expectDenied(c, MARK, [A, TASK, 'exec-1'], PG_UNIQUE_VIOLATION);
      await c.query(`${MARK} ON CONFLICT DO NOTHING`, [A, TASK, 'exec-1']);
      await c.query(MARK, [A, TASK, 'exec-2']);
      const { rows } = await c.query(
        'SELECT exec_id, ended_at IS NOT NULL AS stamped FROM runtime.secret_exec_end ORDER BY exec_id',
      );
      expect(rows).toEqual([
        { exec_id: 'exec-1', stamped: true },
        { exec_id: 'exec-2', stamped: true },
      ]);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('keeps exec ids to 1..128 characters', async () => {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE policy_owner');
      await expectDenied(c, MARK, [A, TASK, ''], PG_CHECK_VIOLATION);
      await expectDenied(c, MARK, [A, TASK, 'e'.repeat(129)], PG_CHECK_VIOLATION);
      await c.query(MARK, [A, TASK, 'e'.repeat(128)]);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('keeps tenants apart: no read and no insert across users', async () => {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE policy_owner');
      await c.query(MARK, [A, TASK, 'exec-1']);
      await asTenant(c, B);
      expect((await c.query('SELECT 1 FROM runtime.secret_exec_end')).rows).toEqual([]);
      // B cannot write a marker for A (RLS WITH CHECK); the same exec id as B's own is another row.
      await expectDenied(c, MARK, [A, TASK, 'exec-9'], PG_INSUFFICIENT_PRIVILEGE);
      await c.query(MARK, [B, TASK, 'exec-1']);
      await asTenant(c, A);
      expect((await c.query('SELECT user_id FROM runtime.secret_exec_end')).rows).toEqual([
        { user_id: A },
      ]);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('gives the Guard insert and read only: no update, no delete, no ended_at', async () => {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE policy_owner');
      await c.query(MARK, [A, TASK, 'exec-1']);
      const denied = (sql: string, params: unknown[]) =>
        expectDenied(c, sql, params, PG_INSUFFICIENT_PRIVILEGE);
      await denied("UPDATE runtime.secret_exec_end SET exec_id = 'x' WHERE exec_id = $1", [
        'exec-1',
      ]);
      await denied("UPDATE runtime.secret_exec_end SET ended_at = now() - interval '1 day'", []);
      await denied('DELETE FROM runtime.secret_exec_end WHERE exec_id = $1', ['exec-1']);
      await denied(
        `INSERT INTO runtime.secret_exec_end (user_id, task_id, exec_id, ended_at)
         VALUES ($1, $2, 'exec-2', now() - interval '1 day')`,
        [A, TASK],
      );
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('gives no other service role anything on the table', async () => {
    for (const role of ['agent_worker_secrets', 'platform_api_secrets', 'runtime_service']) {
      const { rows } = await c.query(
        `SELECT has_table_privilege($1, 'runtime.secret_exec_end', p) AS ok
         FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p`,
        [role],
      );
      expect(
        rows.filter((r: { ok: boolean }) => r.ok),
        role,
      ).toEqual([]);
    }
    const pub = await c.query(
      `SELECT has_table_privilege('public', 'runtime.secret_exec_end', 'SELECT') AS ok`,
    );
    expect(pub.rows).toEqual([{ ok: false }]);
  });

  it('has row-level security forced on the table', async () => {
    const { rows } = await c.query(
      `SELECT relrowsecurity, relforcerowsecurity, pg_get_userbyid(relowner) AS owner
       FROM pg_class WHERE oid = 'runtime.secret_exec_end'::regclass`,
    );
    expect(rows).toEqual([
      { relrowsecurity: true, relforcerowsecurity: true, owner: 'runtime_owner' },
    ]);
  });

  it('applies twice with no change', async () => {
    const sql = await readFile(resolve(migrationsDir, MIGRATION), 'utf8');
    const catalog = async (): Promise<unknown> => {
      const q = (text: string) => c.query(text).then((r) => r.rows);
      const rel = `'runtime.secret_exec_end'::regclass`;
      return [
        await q(`SELECT attname, atttypid::regtype::text, attnotnull, atthasdef
                 FROM pg_attribute WHERE attrelid = ${rel} AND attnum > 0 AND NOT attisdropped
                 ORDER BY attnum`),
        await q(`SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
                 WHERE conrelid = ${rel} ORDER BY conname`),
        await q(`SELECT indexname, indexdef FROM pg_indexes
                 WHERE tablename = 'secret_exec_end' ORDER BY indexname`),
        await q(`SELECT policyname, cmd, qual, with_check FROM pg_policies
                 WHERE tablename = 'secret_exec_end'`),
        await q(`SELECT relacl::text, relrowsecurity, relforcerowsecurity FROM pg_class
                 WHERE oid = ${rel}`),
        await q(`SELECT attname, attacl::text FROM pg_attribute
                 WHERE attrelid = ${rel} AND attacl IS NOT NULL ORDER BY 1`),
      ];
    };
    await c.query('BEGIN');
    try {
      const before = await catalog();
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      expect(await catalog()).toEqual(before);
    } finally {
      await c.query('ROLLBACK');
    }
  });
});
