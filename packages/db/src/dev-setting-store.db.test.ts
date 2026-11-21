import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEV_SETTINGS, DEV_SETTING_KEYS } from '@magnet/api-contract/dev-settings';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  B,
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  dbUrl,
  expectDenied,
  fixture,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { oldDevSettingsTx } from './__fixtures__/old-dev-settings.js';
import { PLAN_OWNER_ROLE, PLAN_ROLE, asRole, planTx } from './__fixtures__/plan.js';
import { REPO_KEY } from './__fixtures__/repo-checks.js';

const FILE = '0207_dev_setting_store.sql';
const PG_CHECK_VIOLATION = '23514';
const AGENT = fixture('DS1');
const OTHER_AGENT = fixture('DS2');
const READ_ROLES = ['runtime_service', 'platform_api_plans'];
const PUT_SQL = `INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
  VALUES ($1, $2, $3, $4, $5::jsonb)`;
const FOR_SQL = 'SELECT runtime.dev_settings_for($1, $2) AS r';

type Scope = 'user' | 'agent' | 'repo';
type View = Record<string, { value: unknown; source: string }>;

/** Writes one store row of `user` as the owner. */
async function put(
  c: pg.Client,
  user: string,
  [scope, scopeId]: [Scope, string],
  key: string,
  value: unknown,
): Promise<void> {
  await asRole(c, PLAN_OWNER_ROLE, user);
  await c.query(PUT_SQL, [user, scope, scopeId, key, JSON.stringify(value)]);
}

/** Runs `sql` as the store's owner under `user` and returns the single value `r`. */
async function one<T>(c: pg.Client, user: string, sql: string, params: unknown[]): Promise<T> {
  await asRole(c, PLAN_OWNER_ROLE, user);
  return (await c.query<{ r: T }>(sql, params)).rows[0]!.r;
}

const bool = (c: pg.Client, agent: string | null, key: string, repo: string | null = null) =>
  one<boolean>(c, A, 'SELECT runtime.dev_setting_bool($1, $2, $3, $4) AS r', [A, agent, repo, key]);
const int = (c: pg.Client, agent: string | null, key: string, min: number, max: number) =>
  one<number | null>(c, A, 'SELECT runtime.dev_setting_int($1, $2, NULL, $3, $4, $5) AS r', [
    A,
    agent,
    key,
    min,
    max,
  ]);

const USER: [Scope, string] = ['user', ''];
const AGENT_SCOPE: [Scope, string] = ['agent', AGENT];
const REPO: [Scope, string] = ['repo', REPO_KEY];

describe.skipIf(!dbUrl)('dev setting store (0207, integration)', () => {
  it('forces row-level security, is owned by runtime_owner and isolates tenants', async () => {
    await planTx(async (c) => {
      const res = await c.query(
        `SELECT pg_get_userbyid(r.relowner) AS owner, r.relrowsecurity AS rls,
           r.relforcerowsecurity AS forced FROM pg_class r
         WHERE r.oid = 'runtime.dev_setting'::regclass`,
      );
      expect(res.rows[0]).toEqual({ owner: 'runtime_owner', rls: true, forced: true });
      const pol = await c.query(
        `SELECT qual, with_check FROM pg_policies
         WHERE schemaname = 'runtime' AND tablename = 'dev_setting' AND policyname = 'tenant_isolation'`,
      );
      expect(pol.rows).toHaveLength(1);
      await put(c, A, USER, 'test_first', true);
      await put(c, B, USER, 'test_first', false);
      const rows = await c.query('SELECT user_id FROM runtime.dev_setting');
      expect(rows.rows).toEqual([{ user_id: B }]);
      await expectDenied(
        c,
        PUT_SQL,
        [A, 'user', '', 'map_in_repo', 'true'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await asRole(c, PLAN_OWNER_ROLE, NO_TENANT);
      expect((await c.query('SELECT 1 FROM runtime.dev_setting')).rows).toEqual([]);
    });
  });

  it('enforces each check of the table', async () => {
    await planTx(async (c) => {
      await asRole(c, PLAN_OWNER_ROLE, A);
      const big = `(SELECT jsonb_agg(md5(i::text)) FROM generate_series(1, 2000) i)`;
      const bigSql = `INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
        VALUES ($1, 'user', '', 'registry_hosts', ${big})`;
      await expectDenied(c, bigSql, [A], PG_CHECK_VIOLATION);
      const bad: unknown[][] = [
        ['team', 'x', 'test_first'],
        ['user', 'x', 'test_first'],
        ['agent', '', 'test_first'],
        ['repo', 'r'.repeat(601), 'no_checks'],
        ['user', '', 'Test_first'],
        ['user', '', 'a'],
        ['user', '', 'k'.repeat(42)],
        ['user', '', '1key'],
      ];
      for (const [scope, scopeId, key] of bad) {
        await expectDenied(c, PUT_SQL, [A, scope, scopeId, key, 'true'], PG_CHECK_VIOLATION);
      }
      await c.query(PUT_SQL, [A, 'repo', 'r'.repeat(600), 'no_checks', 'true']);
      await c.query(PUT_SQL, [A, 'user', '', 'k'.repeat(41), 'true']);
    });
  });

  it.each(READ_ROLES)('lets %s read the store and the view, and not write', async (role) => {
    await planTx(async (c) => {
      await put(c, A, USER, 'test_first', true);
      await asRole(c, role, A);
      const rows = await c.query('SELECT user_id, key FROM runtime.dev_setting');
      expect(rows.rows).toEqual([{ user_id: A, key: 'test_first' }]);
      const view = (await c.query<{ r: View }>(FOR_SQL, [null, null])).rows[0]!.r;
      expect(view['test_first']).toEqual({ value: true, source: 'user' });
      for (const sql of [
        `INSERT INTO runtime.dev_setting (user_id, scope, key, value) VALUES ('${A}', 'user', 'map_in_repo', 'true')`,
        `UPDATE runtime.dev_setting SET value = 'false'`,
        'DELETE FROM runtime.dev_setting',
        `SELECT runtime.dev_setting_raw('${A}', NULL, NULL, 'test_first')`,
      ]) {
        await expectDenied(c, sql, [], PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });

  it('gives the plan worker role neither the store nor the view', async () => {
    await planTx(async (c) => {
      await put(c, A, USER, 'test_first', true);
      await asRole(c, PLAN_ROLE, A);
      await expectDenied(c, 'SELECT 1 FROM runtime.dev_setting', [], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(c, FOR_SQL, [null, null], PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it('matches the catalogue: keys, defaults, user-only keys and valid defaults', async () => {
    await planTx(async (c) => {
      const keys = await one<string[]>(c, A, 'SELECT runtime.dev_setting_keys() AS r', []);
      expect(keys).toEqual([...DEV_SETTING_KEYS]);
      for (const key of DEV_SETTING_KEYS) {
        const spec = DEV_SETTINGS[key];
        const sql = `SELECT jsonb_build_object('d', runtime.dev_setting_default($1),
          'u', runtime.dev_setting_user_only($1),
          'v', runtime.dev_setting_valid($1, runtime.dev_setting_default($1))) AS r`;
        const got = await one<{ d: unknown; u: boolean; v: boolean }>(c, A, sql, [key]);
        expect({ key, ...got }).toEqual({
          key,
          d: spec.default,
          u: spec.scopes.length === 1 && spec.scopes[0] === 'user',
          v: true,
        });
      }
      expect(await one(c, A, "SELECT runtime.dev_setting_default('standards') AS r", [])).toBe(
        null,
      );
    });
  });

  it('resolves the agent row over the user row over the default', async () => {
    await planTx(async (c) => {
      expect(await bool(c, AGENT, 'test_first')).toBe(false);
      await put(c, A, USER, 'test_first', true);
      expect(await bool(c, AGENT, 'test_first')).toBe(true);
      expect(await bool(c, null, 'test_first')).toBe(true);
      await put(c, A, AGENT_SCOPE, 'test_first', false);
      expect(await bool(c, AGENT, 'test_first')).toBe(false);
      expect(await bool(c, OTHER_AGENT, 'test_first')).toBe(true);
      await put(c, B, USER, 'rerun_failed', false);
      expect(await bool(c, AGENT, 'rerun_failed')).toBe(true);
    });
  });

  it('reads a user-only key from the user row and no_checks from the repo row only', async () => {
    await planTx(async (c) => {
      await put(c, A, AGENT_SCOPE, 'follow_up_days', 20);
      expect(await int(c, AGENT, 'follow_up_days', 1, 30)).toBe(7);
      await put(c, A, USER, 'follow_up_days', 10);
      expect(await int(c, AGENT, 'follow_up_days', 1, 30)).toBe(10);
      await put(c, A, USER, 'no_checks', true);
      await put(c, A, AGENT_SCOPE, 'no_checks', true);
      expect(await bool(c, AGENT, 'no_checks', REPO_KEY)).toBe(false);
      await put(c, A, REPO, 'no_checks', true);
      expect(await bool(c, AGENT, 'no_checks', REPO_KEY)).toBe(true);
      expect(await bool(c, AGENT, 'no_checks', 'git.example.org/team/other')).toBe(false);
      expect(await bool(c, AGENT, 'no_checks')).toBe(false);
    });
  });

  it('reads the default for a value of the wrong type or out of range', async () => {
    await planTx(async (c) => {
      await put(c, A, AGENT_SCOPE, 'require_gate', 'true');
      expect(await bool(c, AGENT, 'require_gate')).toBe(false);
      for (const [value, want] of [
        [0, 3],
        [11, 3],
        [2.5, 3],
        ['5', 3],
        [5, 5],
      ] as const) {
        await put(c, A, AGENT_SCOPE, 'verify_attempts', value);
        expect(await int(c, AGENT, 'verify_attempts', 1, 10)).toBe(want);
        await c.query('DELETE FROM runtime.dev_setting WHERE key = $1', ['verify_attempts']);
      }
      expect(await int(c, AGENT, 'wave_width', 1, 16)).toBe(null);
      const text = `SELECT runtime.dev_setting_text($1, $2, NULL, 'review_mode',
        ARRAY['before_ship', 'per_wave', 'off']) AS r`;
      await put(c, A, USER, 'review_mode', 'sometimes');
      expect(await one(c, A, text, [A, AGENT])).toBe('before_ship');
      await c.query(
        "UPDATE runtime.dev_setting SET value = '\"per_wave\"' WHERE key = 'review_mode'",
      );
      expect(await one(c, A, text, [A, AGENT])).toBe('per_wave');
      const json = "SELECT runtime.dev_setting_json($1, $2, NULL, 'wave_width') AS r";
      expect(await one(c, A, json, [A, AGENT])).toBe(null);
      await put(c, A, USER, 'wave_width', 4);
      expect(await one(c, A, json, [A, AGENT])).toBe(4);
    });
  });

  it('skips a bad row: a bad agent row reads the user row, a bad user row the default', async () => {
    await planTx(async (c) => {
      const set = (agentValue: string, userValue: string) =>
        c.query(
          `UPDATE runtime.dev_setting SET value = CASE scope WHEN 'agent' THEN $1 ELSE $2 END::jsonb
           WHERE key = 'require_gate'`,
          [agentValue, userValue],
        );
      await put(c, A, USER, 'require_gate', true);
      await put(c, A, AGENT_SCOPE, 'require_gate', 'yes');
      expect(await bool(c, AGENT, 'require_gate')).toBe(true);
      const view = await one<View>(c, A, FOR_SQL, [AGENT, null]);
      expect(view['require_gate']).toEqual({ value: true, source: 'user' });
      await set('1', 'true');
      expect(await bool(c, AGENT, 'require_gate')).toBe(true);
      await set('true', '"bad"');
      expect(await bool(c, AGENT, 'require_gate')).toBe(true);
      expect(await bool(c, null, 'require_gate')).toBe(false);
      await c.query("DELETE FROM runtime.dev_setting WHERE scope = 'user'");
      await set('"yes"', 'true');
      expect(await bool(c, AGENT, 'require_gate')).toBe(false);
      await put(c, A, USER, 'verify_attempts', 5);
      await put(c, A, AGENT_SCOPE, 'verify_attempts', 11);
      expect(await int(c, AGENT, 'verify_attempts', 1, 10)).toBe(5);
    });
  });

  it('answers every key with its value and source, and nothing without a user', async () => {
    await planTx(async (c) => {
      await put(c, A, USER, 'require_gate', true);
      await put(c, A, AGENT_SCOPE, 'force_with_lease', true);
      await put(c, A, REPO, 'no_checks', true);
      await put(c, A, USER, 'verify_attempts', 11);
      await put(c, A, USER, 'gate_clauses_off', ['checks', 'checks']);
      await put(c, A, USER, 'registry_hosts', ['pkg.example.org', 'Bad Host']);
      const view = await one<View>(c, A, FOR_SQL, [AGENT, REPO_KEY]);
      expect(Object.keys(view).sort()).toEqual([...DEV_SETTING_KEYS].sort());
      expect(view['require_gate']).toEqual({ value: true, source: 'user' });
      expect(view['force_with_lease']).toEqual({ value: true, source: 'agent' });
      expect(view['no_checks']).toEqual({ value: true, source: 'repo' });
      expect(view['verify_attempts']).toEqual({ value: 3, source: 'default' });
      expect(view['gate_clauses_off']).toEqual({ value: [], source: 'default' });
      expect(view['registry_hosts']).toEqual({ value: [], source: 'default' });
      expect(view['wave_width']).toEqual({ value: null, source: 'default' });
      const userLevel = await one<View>(c, A, FOR_SQL, [null, null]);
      expect(userLevel['force_with_lease']).toEqual({ value: false, source: 'default' });
      expect(userLevel['no_checks']).toEqual({ value: false, source: 'default' });
      await c.query(`UPDATE runtime.dev_setting SET value = '["pkg.example.org"]'
        WHERE key = 'registry_hosts'`);
      const hosts = await one<View>(c, A, FOR_SQL, [null, null]);
      expect(hosts['registry_hosts']).toEqual({ value: ['pkg.example.org'], source: 'user' });
      expect(await one(c, NO_TENANT, FOR_SQL, [AGENT, REPO_KEY])).toEqual({});
    });
  });

  it('re-applies cleanly, twice', async () => {
    await oldDevSettingsTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });
});
