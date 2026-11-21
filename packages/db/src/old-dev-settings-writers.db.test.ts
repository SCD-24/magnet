import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEV_SETTINGS } from '@magnet/api-contract/dev-settings';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import { A, B, asTenant, dbUrl, fixture, NO_TENANT } from './__fixtures__/db.js';
import { asOwner, asRole, planTx } from './__fixtures__/plan.js';
import { expectGateRefused } from './__fixtures__/plan-gate.js';
import { REPO_KEY } from './__fixtures__/repo-checks.js';

/**
 * 0218: the three write functions write runtime.dev_setting and answer the keys they answered
 * before, built from the scope's own store rows, else the catalogue default.
 */
const MOVE_SQL = readFileSync(resolve(migrationsDir, '0208_dev_setting_move.sql'), 'utf8');
const LOCK_SQL = readFileSync(resolve(migrationsDir, '0196_repo_check_user_actions.sql'), 'utf8');
const AGENT = fixture('WS1');
const USER_ROLE = 'platform_api_plans';
const REPO_SQL = 'runtime.repo_setting_set($1, $2)';
const AGENT_SQL = 'runtime.dev_agent_setting_set($1, $2, $3)';
const USER_SQL = 'runtime.dev_user_setting_set($1, $2)';
const PUT_SQL = "runtime.dev_setting_put('user', '', $1::jsonb, '[]'::jsonb)";
const COUNT_SQL = 'SELECT count(*)::int AS n FROM runtime.dev_setting WHERE user_id = $1';
const def = (key: keyof typeof DEV_SETTINGS): unknown => DEV_SETTINGS[key].default;

type Row = Record<string, unknown>;

/** The refusal codes the body of runtime.`fn` raises in `sql`, in order. */
function raised(sql: string, fn: string): string[] {
  const start = sql.indexOf(`FUNCTION runtime.${fn}(`);
  const body = sql.slice(start, sql.indexOf('END $$;', start));
  return [...body.matchAll(/RAISE EXCEPTION '([a-z_]+)'/g)].map((m) => m[1]!);
}

/** Calls `sql` as platform_api_plans in tenant `user`, with now() of the transaction as t. */
async function call(c: pg.Client, sql: string, params: unknown[], user = A): Promise<Row> {
  await asRole(c, USER_ROLE, user);
  const res = await c.query<{ r: Row; t: string }>(
    `SELECT ${sql} AS r, to_jsonb(now()) #>> '{}' AS t`,
    params,
  );
  return { ...res.rows[0]!.r, now: res.rows[0]!.t };
}

/** Expects `sql` to be refused with `code` for `user`. */
const refuse = (c: pg.Client, sql: string, params: unknown[], code: string, user = A) =>
  expectGateRefused(c, { role: USER_ROLE, user, sql: `SELECT ${sql} AS r`, params }, code);

/** The number of store rows of `user`. */
async function rows(c: pg.Client, user: string): Promise<number> {
  return (await asOwner<{ n: number }>(c, user, COUNT_SQL, [user]))[0]!.n;
}

describe.skipIf(!dbUrl)('the old dev settings write functions on the store (0218)', () => {
  it('answers the old keys with the catalogue defaults for a scope without a store row', () =>
    planTx(async (c) => {
      const { now, ...repo } = await call(c, 'runtime.repo_setting_set($1, true)', [REPO_KEY]);
      expect(Object.keys(repo).sort()).toEqual(['no_checks', 'repo_key', 'updated_at', 'user_id']);
      const agent = await call(c, AGENT_SQL, [AGENT, null, null]);
      expect(agent).toEqual({
        user_id: A,
        agent_id: AGENT,
        require_gate: def('require_gate'),
        force_with_lease: def('force_with_lease'),
        updated_at: agent['now'],
        now: agent['now'],
      });
      const user = await call(c, USER_SQL, [null, null]);
      expect(user).toEqual({
        user_id: A,
        follow_up: def('follow_up'),
        follow_up_days: def('follow_up_days'),
        updated_at: user['now'],
        now: user['now'],
      });
      expect(now).toBe(repo['updated_at']);
    }));

  it('answers the written value after a write, and keeps it for a NULL field', () =>
    planTx(async (c) => {
      expect(await call(c, REPO_SQL, [REPO_KEY, true])).toMatchObject({
        user_id: A,
        repo_key: REPO_KEY,
        no_checks: true,
      });
      expect(await call(c, REPO_SQL, [REPO_KEY, false])).toMatchObject({ no_checks: false });
      expect(await call(c, AGENT_SQL, [AGENT, true, null])).toMatchObject({
        require_gate: true,
        force_with_lease: def('force_with_lease'),
      });
      expect(await call(c, AGENT_SQL, [AGENT, null, true])).toMatchObject({
        require_gate: true,
        force_with_lease: true,
      });
      expect(await call(c, USER_SQL, [false, 14])).toMatchObject({
        follow_up: false,
        follow_up_days: 14,
      });
      expect(await call(c, USER_SQL, [null, 3])).toMatchObject({
        follow_up: false,
        follow_up_days: 3,
      });
      expect(await rows(c, A)).toBe(5);
    }));

  it('refuses as 0208 does and writes nothing', () =>
    planTx(async (c) => {
      const [noUser, badKey] = raised(LOCK_SQL, 'repo_check_lock');
      const [nullValue] = raised(MOVE_SQL, 'repo_setting_set');
      await refuse(c, REPO_SQL, [REPO_KEY, true], noUser!, NO_TENANT);
      await refuse(c, REPO_SQL, ['', true], badKey!);
      await refuse(c, REPO_SQL, [REPO_KEY, null], nullValue!);
      const agent = raised(MOVE_SQL, 'dev_agent_setting_set');
      expect(agent).toHaveLength(2);
      await refuse(c, AGENT_SQL, [AGENT, true, true], agent[0]!, NO_TENANT);
      await refuse(c, AGENT_SQL, [null, true, true], agent[1]!);
      const user = raised(MOVE_SQL, 'dev_user_setting_set');
      expect(user).toHaveLength(2);
      await refuse(c, USER_SQL, [true, 7], user[0]!, NO_TENANT);
      for (const days of [0, 31]) await refuse(c, USER_SQL, [true, days], user[1]!);
      expect(await rows(c, A)).toBe(0);
    }));

  it('shows another tenant none of the values', () =>
    planTx(async (c) => {
      await call(c, REPO_SQL, [REPO_KEY, true]);
      await call(c, AGENT_SQL, [AGENT, true, true]);
      await call(c, USER_SQL, [false, 14]);
      await asRole(c, USER_ROLE, B);
      expect((await c.query('SELECT 1 FROM runtime.dev_setting')).rows).toEqual([]);
      expect(await call(c, REPO_SQL, [REPO_KEY, false], B)).toMatchObject({ user_id: B });
      expect(await call(c, AGENT_SQL, [AGENT, null, null], B)).toMatchObject({
        require_gate: def('require_gate'),
        force_with_lease: def('force_with_lease'),
      });
      expect(await call(c, USER_SQL, [null, null], B)).toMatchObject({
        follow_up: def('follow_up'),
        follow_up_days: def('follow_up_days'),
      });
      expect(await rows(c, A)).toBe(5);
    }));

  it('keeps runtime.dev_setting_put working beside them', () =>
    planTx(async (c) => {
      const res = await call(c, PUT_SQL, [JSON.stringify({ follow_up_days: 5 })]);
      expect(res).toMatchObject({ scope: 'user', scope_id: '', values: { follow_up_days: 5 } });
      expect(await call(c, USER_SQL, [null, null])).toMatchObject({ follow_up_days: 5 });
    }));

  it('removes a deleted user’s store rows without an error and keeps another user’s', () =>
    planTx(async (c) => {
      for (const u of [A, B]) {
        await c.query('RESET ROLE');
        await asTenant(c, u);
        await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [u, `ow-${u}`]);
        await call(c, AGENT_SQL, [AGENT, true, true], u);
        await call(c, USER_SQL, [false, 9], u);
      }
      await c.query('RESET ROLE');
      await asTenant(c, A);
      await c.query('DELETE FROM registry."user" WHERE id = $1', [A]);
      expect(await rows(c, A)).toBe(0);
      expect(await rows(c, B)).toBe(4);
    }));
});
