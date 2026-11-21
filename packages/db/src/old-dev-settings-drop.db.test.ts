import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  asTenant,
  dbUrl,
  fixture,
  lockMigrationDdl,
  NO_TENANT,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { restoreOldDevSettings } from './__fixtures__/old-dev-settings.js';
import { asOwner, asRole, planTx } from './__fixtures__/plan.js';
import { REPO_KEY } from './__fixtures__/repo-checks.js';

const MIGRATION = readFileSync(resolve(migrationsDir, '0218_drop_old_dev_settings.sql'), 'utf8');
const AGENT = fixture('DR1');
const USER_ROLE = 'platform_api_plans';
const MIRROR_FUNCTIONS = [
  'dev_setting_mirror_out',
  'dev_agent_setting_mirror_in',
  'repo_setting_mirror_in',
  'dev_user_setting_mirror_in',
  'dev_setting_mirror_row',
  'dev_setting_mirror_put',
];
/** What the catalog still holds of the three tables, the six mirror functions and the trigger. */
const LEFT_SQL = `SELECT
  (SELECT count(*)::int FROM unnest(ARRAY['runtime.dev_agent_setting', 'runtime.repo_setting',
    'runtime.dev_user_setting']) t WHERE to_regclass(t) IS NOT NULL) AS tables,
  (SELECT count(*)::int FROM pg_proc
    WHERE pronamespace = 'runtime'::regnamespace AND proname = ANY ($1::text[])) AS functions,
  (SELECT count(*)::int FROM pg_trigger
    WHERE tgrelid = 'runtime.dev_setting'::regclass AND NOT tgisinternal) AS triggers`;
const GONE = { tables: 0, functions: 0, triggers: 0 };
const STORE_SQL = `SELECT scope, scope_id, key, value, updated_at FROM runtime.dev_setting
  WHERE user_id = $1 ORDER BY scope, scope_id, key`;
/** The definitions 0218 replaces; a second apply must leave them as the first left them. */
const DEFS_SQL = `SELECT p.proname, pg_get_functiondef(p.oid) AS def, p.proacl::text AS acl,
    pg_get_userbyid(p.proowner) AS owner
  FROM pg_proc p WHERE p.pronamespace = 'runtime'::regnamespace AND p.proname IN
    ('repo_setting_set', 'dev_agent_setting_set', 'dev_user_setting_set', 'purge_user_dev_settings')
  ORDER BY 1`;
const NOTICE = /^0218: dropping runtime\.dev_agent_setting \((\d+) rows\)/;

type Row = Record<string, unknown>;

/** The tables, mirror functions and store triggers the catalog holds. */
async function left(c: pg.Client): Promise<unknown> {
  return (await c.query(LEFT_SQL, [MIRROR_FUNCTIONS])).rows[0];
}

/** Applies 0218 as the migrator, with no app.user_id; returns its NOTICE. */
async function drop(c: pg.Client): Promise<string> {
  await c.query('RESET ROLE');
  await asTenant(c, NO_TENANT);
  const notes: string[] = [];
  const on = (n: { message?: string }): void => {
    notes.push(n.message ?? '');
  };
  c.on('notice', on);
  try {
    await reapplyMigrationSql(c, MIGRATION);
  } finally {
    c.off('notice', on);
  }
  return notes.find((m) => NOTICE.test(m)) ?? '';
}

/** Calls `sql` (one jsonb result named r) as platform_api_plans in tenant A. */
async function call(c: pg.Client, sql: string, params: unknown[]): Promise<Row> {
  await asRole(c, USER_ROLE, A);
  return (await c.query<{ r: Row }>(`SELECT ${sql} AS r`, params)).rows[0]!.r;
}

/** Sets require_gate, no_checks and follow_up_days of A through the three write functions. */
async function writeThree(c: pg.Client): Promise<void> {
  await call(c, 'runtime.dev_agent_setting_set($1, true, NULL)', [AGENT]);
  await call(c, 'runtime.repo_setting_set($1, true)', [REPO_KEY]);
  await call(c, 'runtime.dev_user_setting_set(NULL, 14)', []);
}

describe.skipIf(!dbUrl)('drop of the old dev settings tables (0218, integration)', () => {
  it('leaves no old table, mirror function or store trigger on the migrated database', () =>
    planTx(async (c) => {
      expect(await left(c)).toEqual(GONE);
    }));

  it('drops tables, trigger and functions and keeps every store value and reader', () =>
    planTx(async (c) => {
      await restoreOldDevSettings(c);
      expect(await left(c)).toEqual({ tables: 3, functions: 6, triggers: 1 });
      await writeThree(c);
      const before = await asOwner(c, A, STORE_SQL, [A]);
      expect(before).toHaveLength(3);
      expect(await drop(c)).toBe(
        '0218: dropping runtime.dev_agent_setting (1 rows), runtime.repo_setting (1 rows), ' +
          'runtime.dev_user_setting (1 rows); their values live in runtime.dev_setting since 0208',
      );
      expect(await left(c)).toEqual(GONE);
      expect(await asOwner(c, A, STORE_SQL, [A])).toEqual(before);
      const gate = await asOwner(c, A, 'SELECT runtime.agent_requires_gate($1, $2) AS r', [
        A,
        AGENT,
      ]);
      expect(gate).toEqual([{ r: true }]);
      const view = await call(c, 'runtime.dev_settings_for($1, $2)', [AGENT, REPO_KEY]);
      expect(view).toMatchObject({
        require_gate: { value: true, source: 'agent' },
        no_checks: { value: true, source: 'repo' },
        follow_up_days: { value: 14, source: 'user' },
      });
    }));

  it('applies twice in one transaction, and the second apply changes nothing', () =>
    planTx(async (c) => {
      await restoreOldDevSettings(c);
      await writeThree(c);
      await drop(c);
      const store = await asOwner(c, A, STORE_SQL, [A]);
      await c.query('RESET ROLE');
      const defs = (await c.query(DEFS_SQL)).rows;
      expect(defs).toHaveLength(4);
      expect(await drop(c)).toMatch(/\(0 rows\), .*\(0 rows\), .*\(0 rows\);/);
      expect(await left(c)).toEqual(GONE);
      expect((await c.query(DEFS_SQL)).rows).toEqual(defs);
      expect(await asOwner(c, A, STORE_SQL, [A])).toEqual(store);
    }));

  it('keeps FORCE ROW LEVEL SECURITY on runtime.dev_setting', () =>
    planTx(async (c) => {
      await restoreOldDevSettings(c);
      await drop(c);
      const sql = `SELECT relrowsecurity AS rls, relforcerowsecurity AS forced FROM pg_class
        WHERE oid = 'runtime.dev_setting'::regclass`;
      expect((await c.query(sql)).rows).toEqual([{ rls: true, forced: true }]);
    }));

  it('sets lock_timeout before its first lock or table change and says to run it again', () =>
    planTx(async (c) => {
      await lockMigrationDdl(c);
      const code = MIGRATION.split('\n').filter((l) => !l.startsWith('--') && l.trim() !== '');
      expect(code[0]).toBe("SET LOCAL lock_timeout = '5s';");
      expect(code[1]).toBe('LOCK TABLE runtime.dev_setting IN ACCESS EXCLUSIVE MODE;');
      const at = MIGRATION.indexOf('SET LOCAL lock_timeout');
      expect(at).toBeLessThan(MIGRATION.indexOf('LOCK TABLE'));
      expect(at).toBeLessThan(MIGRATION.indexOf('ALTER TABLE'));
      const header = MIGRATION.replace(/\n-- /g, ' ');
      expect(header).toContain(
        'On a lock timeout or a deadlock error nothing has changed; run the migration again.',
      );
    }));
});
