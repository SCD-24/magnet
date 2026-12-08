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

const MIGRATION = '0324_secret_window.sql';
const PG_FK_VIOLATION = '23503';
const AGENT = fixture('X1');
const OTHER_AGENT = fixture('X2');
const VM = fixture('V1');
const OTHER_VM = fixture('V2');
const TASK = fixture('T1');
const NOW_PLUS_10_MIN = "now() + interval '10 minutes'";
const INSERT_WINDOW = `INSERT INTO runtime.secret_window
  (user_id, agent_id, secret_id, vm_id, task_id, exec_id, expires_at)
  VALUES ($1, $2, $3, $4, $5, 'exec-1', ${NOW_PLUS_10_MIN}) RETURNING id`;

describe.skipIf(!dbUrl)('secret window table, migration 0324 (integration)', () => {
  let c: pg.Client;

  beforeAll(async () => {
    await migrate(dbUrl);
    c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
  });

  afterAll(async () => {
    await c.end();
  });

  /** Runs `fn` as `role` for `user` in a transaction that is always rolled back. */
  async function asRole(role: string, user: string, fn: () => Promise<void>): Promise<void> {
    await c.query('BEGIN');
    try {
      await asTenant(c, user);
      await c.query(`SET LOCAL ROLE ${role}`);
      await fn();
    } finally {
      await c.query('ROLLBACK');
    }
  }

  /** Seeds one secret of `user` (as the secrets writer) and returns its id. */
  async function seedSecret(user: string, name = 'github'): Promise<string> {
    await c.query('SET LOCAL ROLE platform_api_secrets');
    const { rows } = await c.query<{ id: string }>(
      `INSERT INTO runtime.user_secret (user_id, name, host, scheme)
       VALUES ($1, $2, $3, 'bearer') RETURNING id`,
      [user, name, `${name}.example.com`],
    );
    await c.query('RESET ROLE');
    return rows[0]?.id ?? '';
  }

  /** As the Guard, opens a window; returns the new row id. */
  async function open(user: string, secret: string, agent = AGENT, vm = VM): Promise<string> {
    const { rows } = await c.query<{ id: string }>(INSERT_WINDOW, [user, agent, secret, vm, TASK]);
    return rows[0]?.id ?? '';
  }

  it('adds ask_each_time to user_secret, false by default, and the Guard may read it', async () => {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      const secret = await seedSecret(A);
      await c.query('SET LOCAL ROLE policy_owner');
      // The Guard's column grant does not include id, so it finds the row by name.
      const read = await c.query(
        "SELECT ask_each_time FROM runtime.user_secret WHERE name = 'github'",
      );
      expect(read.rows).toEqual([{ ask_each_time: false }]);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE platform_api_secrets');
      await c.query('UPDATE runtime.user_secret SET ask_each_time = true WHERE id = $1', [secret]);
      const after = await c.query('SELECT ask_each_time FROM runtime.user_secret WHERE id = $1', [
        secret,
      ]);
      expect(after.rows).toEqual([{ ask_each_time: true }]);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('opens a window for ten minutes and no longer', async () => {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      const secret = await seedSecret(A);
      await c.query('SET LOCAL ROLE policy_owner');
      const sql = `INSERT INTO runtime.secret_window
        (user_id, agent_id, secret_id, vm_id, task_id, exec_id, expires_at)
        VALUES ($1, $2, $3, $4, $5, 'exec-1', ${'$6'}::timestamptz)`;
      const at = (expr: string) =>
        c.query<{ t: string }>(`SELECT (${expr})::text AS t`).then((r) => r.rows[0]?.t ?? '');
      const params = (t: string) => [A, AGENT, secret, VM, TASK, t];
      await expectDenied(c, sql, params(await at(`now() + interval '10 minutes 1 ms'`)), PG_CHECK_VIOLATION);
      await expectDenied(c, sql, params(await at(`now() + interval '1 day'`)), PG_CHECK_VIOLATION);
      await expectDenied(c, sql, params(await at('now()')), PG_CHECK_VIOLATION);
      await expectDenied(c, sql, params(await at(`now() - interval '1 minute'`)), PG_CHECK_VIOLATION);
      await c.query(sql, params(await at(NOW_PLUS_10_MIN)));
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('keeps one open window per agent, secret and VM, and frees it on close', async () => {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      const secret = await seedSecret(A);
      const other = await seedSecret(A, 'gitlab');
      await c.query('SET LOCAL ROLE policy_owner');
      const first = await open(A, secret);
      await expectDenied(c, INSERT_WINDOW, [A, AGENT, secret, VM, TASK], PG_UNIQUE_VIOLATION);
      // Another agent, another VM and another secret are other windows.
      await open(A, secret, OTHER_AGENT);
      await open(A, secret, AGENT, OTHER_VM);
      await open(A, other);
      await c.query('UPDATE runtime.secret_window SET closed_at = now() WHERE id = $1', [first]);
      await open(A, secret);
      const { rows } = await c.query(
        'SELECT count(*)::int AS n FROM runtime.secret_window WHERE closed_at IS NULL',
      );
      expect(rows).toEqual([{ n: 4 }]);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('rejects a close before the open', async () => {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      const secret = await seedSecret(A);
      await c.query('SET LOCAL ROLE policy_owner');
      const id = await open(A, secret);
      await expectDenied(
        c,
        "UPDATE runtime.secret_window SET closed_at = now() - interval '1 hour' WHERE id = $1",
        [id],
        PG_CHECK_VIOLATION,
      );
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('keeps tenants apart: no read, close or insert across users', async () => {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      const secret = await seedSecret(A);
      await c.query('SET LOCAL ROLE policy_owner');
      const id = await open(A, secret);
      // Tenant B sees nothing and closes nothing.
      await asTenant(c, B);
      expect((await c.query('SELECT id FROM runtime.secret_window')).rows).toEqual([]);
      const closed = await c.query(
        'UPDATE runtime.secret_window SET closed_at = now() WHERE id = $1',
        [id],
      );
      expect(closed.rowCount).toBe(0);
      // B cannot write a row for A (RLS WITH CHECK) ...
      await expectDenied(
        c,
        INSERT_WINDOW,
        [A, AGENT, secret, VM, TASK],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      // ... nor name A's secret in a row of its own (the key carries the tenant).
      await expectDenied(c, INSERT_WINDOW, [B, AGENT, secret, VM, TASK], PG_FK_VIOLATION);
      await asTenant(c, A);
      expect((await c.query('SELECT id FROM runtime.secret_window')).rows).toEqual([{ id }]);
      expect((await c.query('SELECT closed_at FROM runtime.secret_window')).rows).toEqual([
        { closed_at: null },
      ]);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('cannot join a window to another tenant secret even without row-level security', async () => {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      const secret = await seedSecret(A);
      // The owner bypasses nothing under FORCE, so turn RLS off for this transaction only.
      await c.query('ALTER TABLE runtime.secret_window NO FORCE ROW LEVEL SECURITY');
      await c.query('ALTER TABLE runtime.secret_window DISABLE ROW LEVEL SECURITY');
      await expectDenied(c, INSERT_WINDOW, [B, AGENT, secret, VM, TASK], PG_FK_VIOLATION);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('deletes a secret’s windows with the secret', async () => {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      const secret = await seedSecret(A);
      await c.query('SET LOCAL ROLE policy_owner');
      await open(A, secret);
      await c.query('RESET ROLE');
      await c.query('DELETE FROM runtime.user_secret WHERE id = $1', [secret]);
      expect((await c.query('SELECT 1 FROM runtime.secret_window')).rows).toEqual([]);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('keeps a close final: no reopening and no close in the future', async () => {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      const secret = await seedSecret(A);
      await c.query('SET LOCAL ROLE policy_owner');
      const id = await open(A, secret);
      await expectDenied(
        c,
        "UPDATE runtime.secret_window SET closed_at = now() + interval '1 year' WHERE id = $1",
        [id],
        PG_CHECK_VIOLATION,
      );
      await c.query('UPDATE runtime.secret_window SET closed_at = now() WHERE id = $1', [id]);
      await expectDenied(
        c,
        'UPDATE runtime.secret_window SET closed_at = NULL WHERE id = $1',
        [id],
        PG_CHECK_VIOLATION,
      );
      await expectDenied(
        c,
        "UPDATE runtime.secret_window SET closed_at = now() + interval '1 minute' WHERE id = $1",
        [id],
        PG_CHECK_VIOLATION,
      );
      const { rows } = await c.query(
        'SELECT closed_at IS NOT NULL AS closed FROM runtime.secret_window WHERE id = $1',
        [id],
      );
      expect(rows).toEqual([{ closed: true }]);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('gives the Guard only what it needs and the worker nothing', async () => {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      const secret = await seedSecret(A);
      await c.query('SET LOCAL ROLE policy_owner');
      const id = await open(A, secret);
      const denied = (sql: string, params: unknown[]) =>
        expectDenied(c, sql, params, PG_INSUFFICIENT_PRIVILEGE);
      await denied('DELETE FROM runtime.secret_window WHERE id = $1', [id]);
      await denied(`UPDATE runtime.secret_window SET expires_at = ${NOW_PLUS_10_MIN} WHERE id = $1`, [id]);
      await denied("UPDATE runtime.secret_window SET opened_at = now() - interval '1 day' WHERE id = $1", [id]);
      await denied('UPDATE runtime.secret_window SET agent_id = $2 WHERE id = $1', [id, OTHER_AGENT]);
      await denied(
        `INSERT INTO runtime.secret_window
          (user_id, agent_id, secret_id, vm_id, task_id, exec_id, expires_at, opened_at)
          VALUES ($1, $2, $3, $4, $5, 'e', now() + interval '1 hour', now() - interval '1 hour')`,
        [A, OTHER_AGENT, secret, VM, TASK],
      );
      await denied(
        `INSERT INTO runtime.secret_window
          (user_id, agent_id, secret_id, vm_id, task_id, exec_id, expires_at, closed_at)
          VALUES ($1, $2, $3, $4, $5, 'e', ${NOW_PLUS_10_MIN}, now())`,
        [A, OTHER_AGENT, secret, VM, TASK],
      );
      await c.query('RESET ROLE');
      for (const role of ['agent_worker_secrets', 'platform_api_secrets', 'runtime_service']) {
        const { rows } = await c.query(
          `SELECT has_table_privilege($1, 'runtime.secret_window', p) AS ok
           FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p`,
          [role],
        );
        expect(rows.filter((r: { ok: boolean }) => r.ok), role).toEqual([]);
      }
      const pub = await c.query(
        `SELECT has_table_privilege('public', 'runtime.secret_window', 'SELECT') AS ok`,
      );
      expect(pub.rows).toEqual([{ ok: false }]);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('has row-level security forced on the table', async () => {
    const { rows } = await c.query(
      `SELECT relrowsecurity, relforcerowsecurity, pg_get_userbyid(relowner) AS owner
       FROM pg_class WHERE oid = 'runtime.secret_window'::regclass`,
    );
    expect(rows).toEqual([
      { relrowsecurity: true, relforcerowsecurity: true, owner: 'runtime_owner' },
    ]);
  });

  it('applies twice with no change', async () => {
    const sql = await readFile(resolve(migrationsDir, MIGRATION), 'utf8');
    const catalog = async (): Promise<unknown> => {
      const q = (text: string) => c.query(text).then((r) => r.rows);
      return [
        await q(`SELECT attname, atttypid::regtype::text, attnotnull, atthasdef
                 FROM pg_attribute WHERE attrelid IN ('runtime.secret_window'::regclass)
                 AND attnum > 0 AND NOT attisdropped ORDER BY attnum`),
        await q(`SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
                 WHERE conrelid = 'runtime.secret_window'::regclass ORDER BY conname`),
        await q(`SELECT indexname, indexdef FROM pg_indexes
                 WHERE tablename IN ('secret_window', 'user_secret') ORDER BY indexname`),
        await q(`SELECT tgname, pg_get_triggerdef(oid) FROM pg_trigger
                 WHERE tgrelid = 'runtime.secret_window'::regclass AND NOT tgisinternal`),
        await q(`SELECT proname, pg_get_userbyid(proowner), proacl::text FROM pg_proc
                 WHERE proname = 'secret_window_close_only'`),
        await q(`SELECT policyname, cmd, qual, with_check FROM pg_policies
                 WHERE tablename = 'secret_window'`),
        await q(`SELECT relacl::text FROM pg_class
                 WHERE oid IN ('runtime.secret_window'::regclass, 'runtime.user_secret'::regclass)
                 ORDER BY relname`),
        await q(`SELECT attrelid::regclass::text, attname, attacl::text FROM pg_attribute
                 WHERE attrelid IN ('runtime.secret_window'::regclass, 'runtime.user_secret'::regclass)
                 AND attacl IS NOT NULL ORDER BY 1, 2`),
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
