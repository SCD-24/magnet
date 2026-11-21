import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { asOwner, asRole, PLAN_OWNER_ROLE, planTx } from './__fixtures__/plan.js';
import {
  callAs,
  expectGateRefused,
  facts,
  finishGate,
  seedGatePlan,
  seedGateRun,
  USER_ROLE,
} from './__fixtures__/plan-gate.js';
import { REPO_KEY, RUNTIME_ROLE } from './__fixtures__/repo-checks.js';
import { restoreOldDevSettings } from './__fixtures__/old-dev-settings.js';

const MIGRATION = readFileSync(resolve(migrationsDir, '0208_dev_setting_move.sql'), 'utf8');
const U = fixture('EA');
const OFF = fixture('EC');
const GATED = fixture('ED');
const BOTH = fixture('EE');
const AGENT = fixture('EF');
const TABLES = ['dev_agent_setting', 'dev_user_setting', 'repo_setting', 'dev_setting'];
const PUT_SQL = 'SELECT runtime.dev_setting_put($1, $2, $3::jsonb, $4::jsonb) AS r';
const GATE_SQL = 'SELECT runtime.agent_requires_gate($1, $2) AS r';
const STORE_SQL = `SELECT scope, scope_id, key, value FROM runtime.dev_setting
  WHERE user_id = $1 ORDER BY scope, scope_id, key`;
const AGENT_ROW_SQL = `INSERT INTO runtime.dev_agent_setting
  (user_id, agent_id, require_gate, force_with_lease) VALUES ($1, $2, $3, $4)`;
const MAX_KEYS = 32;

type Row = Record<string, unknown>;
type Put = [scope: string, scopeId: string, set: Row, clear?: unknown[]];

/**
 * 0218 dropped the three old settings tables and the mirror; an installation upgrading from
 * before 0207 still runs 0207 and 0208 with them. Each case runs on that state, rebuilt in its
 * transaction.
 */
const oldTx = (fn: (c: pg.Client) => Promise<void>): Promise<void> =>
  planTx(async (c) => {
    await restoreOldDevSettings(c);
    await fn(c);
  });

/** Runs `sql` as the owner with app.user_id empty and FORCE RLS lifted: no mirror fires. */
async function bare(c: pg.Client, sql: string, params: unknown[] = []): Promise<void> {
  await asRole(c, PLAN_OWNER_ROLE, NO_TENANT);
  for (const t of TABLES) await c.query(`ALTER TABLE runtime.${t} NO FORCE ROW LEVEL SECURITY`);
  await c.query(sql, params);
}

/** Seeds the old rows of U the move copies: agents off, gated, and gated with lease. */
async function seedOld(c: pg.Client): Promise<void> {
  await bare(c, AGENT_ROW_SQL, [U, OFF, false, false]);
  await bare(c, AGENT_ROW_SQL, [U, GATED, true, false]);
  await bare(c, AGENT_ROW_SQL, [U, BOTH, true, true]);
  const repo =
    'INSERT INTO runtime.repo_setting (user_id, repo_key, no_checks) VALUES ($1, $2, true)';
  await bare(c, repo, [U, REPO_KEY]);
  const user = `INSERT INTO runtime.dev_user_setting (user_id, follow_up, follow_up_days)
    VALUES ($1, false, 9)`;
  await bare(c, user, [U]);
}

/** Re-applies 0208 as the migrator, with no app.user_id; returns its NOTICE. */
async function move(c: pg.Client): Promise<string> {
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
  return notes.find((m) => m.startsWith('dev settings moved')) ?? '';
}

/** The store rows of U as [scope, scope_id, key, value]. */
async function store(c: pg.Client): Promise<unknown[][]> {
  const rows = await asOwner(c, U, STORE_SQL, [U]);
  return rows.map((r) => [r['scope'], r['scope_id'], r['key'], r['value']]);
}

const put = (c: pg.Client, [scope, id, set, clear = []]: Put): Promise<Row> =>
  callAs<Row>(c, USER_ROLE, U, PUT_SQL, [scope, id, JSON.stringify(set), JSON.stringify(clear)]);

const refusePut = (c: pg.Client, args: unknown[], code: string, user = U): Promise<void> =>
  expectGateRefused(c, { role: USER_ROLE, user, sql: PUT_SQL, params: args }, code);

const gated = async (c: pg.Client, agent: string): Promise<unknown> =>
  (await asOwner(c, U, GATE_SQL, [U, agent]))[0]!['r'];

const MOVED = [
  ['agent', OFF, 'require_gate', false],
  ['agent', GATED, 'require_gate', true],
  ['agent', BOTH, 'force_with_lease', true],
  ['agent', BOTH, 'require_gate', true],
  ['repo', REPO_KEY, 'no_checks', true],
  ['user', '', 'follow_up', false],
  ['user', '', 'follow_up_days', 9],
];

describe.skipIf(!dbUrl)('dev setting move (0208, integration)', () => {
  it('copies every old row, a FALSE gate row too, and only a TRUE force_with_lease', () =>
    oldTx(async (c) => {
      await seedOld(c);
      expect(await move(c)).toMatch(/[1-9]\d* agent rows, [1-9]\d* repo rows, [1-9]\d* user rows/);
      expect(await store(c)).toEqual(MOVED);
    }));

  it('keeps a moved agent off under a user-level require_gate true; an agent row wins', () =>
    oldTx(async (c) => {
      await seedOld(c);
      await move(c);
      await put(c, ['user', '', { require_gate: true }]);
      expect(await gated(c, OFF)).toBe(false);
      expect(await gated(c, AGENT)).toBe(true);
      await put(c, ['user', '', { require_gate: false }]);
      expect(await gated(c, GATED)).toBe(true);
      expect(await gated(c, AGENT)).toBe(false);
    }));

  it('changes nothing on a second run and keeps a store value changed after the move', () =>
    oldTx(async (c) => {
      await seedOld(c);
      await move(c);
      const flip = `UPDATE runtime.dev_setting SET value = 'false'
        WHERE user_id = $1 AND scope_id = $2 AND key = 'require_gate'`;
      await bare(c, flip, [U, GATED]);
      expect(await move(c)).toBe('dev settings moved: 0 agent rows, 0 repo rows, 0 user rows');
      const after = MOVED.map((r) => (r[1] === GATED ? [...r.slice(0, 3), false] : r));
      expect(await store(c)).toEqual(after);
    }));

  it('sets lock_timeout first, locks the four tables, carries the deploy note, restores FORCE', () =>
    oldTx(async (c) => {
      const code = MIGRATION.split('\n').filter((l) => !l.startsWith('--') && l.trim() !== '');
      expect(code[0]).toBe("SET LOCAL lock_timeout = '5s';");
      expect(MIGRATION.indexOf('SET LOCAL lock_timeout')).toBeLessThan(
        MIGRATION.indexOf('LOCK TABLE'),
      );
      expect(code.slice(1, 3).join(' ')).toBe(
        'LOCK TABLE runtime.dev_agent_setting, runtime.dev_user_setting, runtime.repo_setting,' +
          '   runtime.dev_setting IN ACCESS EXCLUSIVE MODE;',
      );
      const header = MIGRATION.replace(/\n-- /g, ' ');
      expect(header).toContain('On a lock timeout or a deadlock error nothing has changed; run');
      expect(header).toContain('CAN cross with this lock: it waits behind it, or the two deadlock');
      await bare(c, 'SELECT 1');
      await move(c);
      const sql = `SELECT bool_and(relforcerowsecurity) AS f, count(*)::int AS n FROM pg_class
        WHERE oid = ANY (ARRAY[${TABLES.map((t) => `'runtime.${t}'::regclass`).join(', ')}])`;
      expect((await c.query(sql)).rows).toEqual([{ f: true, n: TABLES.length }]);
    }));
});

describe.skipIf(!dbUrl)('set D writers on the store (0208, integration)', () => {
  const call = (c: pg.Client, sql: string, params: unknown[]): Promise<Row> =>
    callAs<Row>(c, USER_ROLE, U, `SELECT ${sql} AS r`, params);
  const keys = (r: Row): string[] => Object.keys(r).sort();

  it('repo_setting_set writes the store and returns the old row', () =>
    oldTx(async (c) => {
      await move(c);
      const res = await call(c, 'runtime.repo_setting_set($1, $2)', [REPO_KEY, true]);
      expect(res).toMatchObject({ user_id: U, repo_key: REPO_KEY, no_checks: true });
      expect(keys(res)).toEqual(['no_checks', 'repo_key', 'updated_at', 'user_id']);
      expect(await store(c)).toEqual([['repo', REPO_KEY, 'no_checks', true]]);
    }));

  it('dev_agent_setting_set writes only the fields given and returns the old row', () =>
    oldTx(async (c) => {
      await move(c);
      const sql = 'runtime.dev_agent_setting_set($1, $2, $3)';
      const res = await call(c, sql, [AGENT, null, true]);
      expect(res).toMatchObject({ agent_id: AGENT, require_gate: false, force_with_lease: true });
      expect(keys(res)).toEqual([
        'agent_id',
        'force_with_lease',
        'require_gate',
        'updated_at',
        'user_id',
      ]);
      expect(await store(c)).toEqual([['agent', AGENT, 'force_with_lease', true]]);
      expect(await call(c, sql, [AGENT, false, null])).toMatchObject({ require_gate: false });
      expect(await call(c, sql, [OFF, null, null])).toMatchObject({
        user_id: U,
        agent_id: OFF,
        require_gate: false,
        force_with_lease: false,
      });
      expect(await store(c)).toEqual([
        ['agent', AGENT, 'force_with_lease', true],
        ['agent', AGENT, 'require_gate', false],
      ]);
    }));

  it('dev_user_setting_set writes the store and returns the old row', () =>
    oldTx(async (c) => {
      await move(c);
      const sql = 'runtime.dev_user_setting_set($1, $2)';
      const res = await call(c, sql, [null, 3]);
      expect(res).toMatchObject({ user_id: U, follow_up: true, follow_up_days: 3 });
      expect(keys(res)).toEqual(['follow_up', 'follow_up_days', 'updated_at', 'user_id']);
      expect(await call(c, sql, [false, null])).toMatchObject({ follow_up: false });
      expect(await store(c)).toEqual([
        ['user', '', 'follow_up', false],
        ['user', '', 'follow_up_days', 3],
      ]);
    }));
});

describe.skipIf(!dbUrl)('dev_setting_put (0208, integration)', () => {
  it('sets and clears in one call, answers the scope, and mirrors the old table', () =>
    oldTx(async (c) => {
      await put(c, ['agent', AGENT, { require_gate: true, verify_attempts: 5 }]);
      const res = await put(c, ['agent', AGENT, { force_with_lease: true }, ['require_gate']]);
      expect(res).toEqual({
        scope: 'agent',
        scope_id: AGENT,
        values: { force_with_lease: true, verify_attempts: 5 },
      });
      const old = 'SELECT require_gate, force_with_lease FROM runtime.dev_agent_setting';
      expect(await asOwner(c, U, old)).toEqual([{ require_gate: false, force_with_lease: true }]);
    }));

  it('refuses no user, a bad scope, bad lists and keys, and a key out of its scope', () =>
    oldTx(async (c) => {
      const ok = [JSON.stringify({ follow_up: true }), '[]'];
      await refusePut(c, ['user', '', ...ok], 'setting_invalid', NO_TENANT);
      const scopes = [
        ['team', ''],
        ['user', 'x'],
        ['agent', 'not-an-agent'],
        ['repo', ''],
        ['repo', 'k'.repeat(601)],
        ['user', null],
      ];
      for (const s of scopes) await refusePut(c, [...s, ...ok], 'setting_scope');
      const many = Object.fromEntries(Array.from({ length: MAX_KEYS + 1 }, (_, i) => [`k${i}`, 1]));
      const lists = [
        ['[]', '[]'],
        ['{}', '[]'],
        ['{}', '{}'],
        [null, '[]'],
        ['{}', '[1]'],
        [JSON.stringify(many), '[]'],
        ['{"Bad":1}', '[]'],
        ['{}', '["9x"]'],
      ];
      for (const l of lists) await refusePut(c, ['user', '', ...l], 'setting_invalid');
      await refusePut(c, ['repo', REPO_KEY, '{"require_gate":true}', '[]'], 'setting_scope');
      await refusePut(c, ['agent', AGENT, '{"follow_up":false}', '[]'], 'setting_scope');
      await refusePut(c, ['agent', AGENT, '{}', '["registry_hosts"]'], 'setting_scope');
      expect(await store(c)).toEqual([]);
    }));

  it('refuses more than 64 rows in a scope and keeps the rows it had', () =>
    oldTx(async (c) => {
      const keys = (from: number, n: number): Row =>
        Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${from + i}`, i]));
      await put(c, ['user', '', keys(0, MAX_KEYS)]);
      const full = await put(c, ['user', '', keys(MAX_KEYS, MAX_KEYS)]);
      expect(Object.keys(full['values'] as Row)).toHaveLength(2 * MAX_KEYS);
      await refusePut(c, ['user', '', JSON.stringify({ k99: 1 }), '[]'], 'setting_cap');
      expect(await store(c)).toHaveLength(2 * MAX_KEYS);
    }));

  it('lets only platform_api_plans execute it', () =>
    oldTx(async (c) => {
      for (const role of ['agent_worker_plan', RUNTIME_ROLE]) {
        await asRole(c, role, U);
        const args = ['user', '', '{"follow_up":true}', '[]'];
        await expectDenied(c, PUT_SQL, args, PG_INSUFFICIENT_PRIVILEGE);
      }
    }));
});

describe.skipIf(!dbUrl)('plan_gate_finish reads the store (0208, integration)', () => {
  /** Finishes a clean gate of a new plan of AGENT. */
  async function finish(c: pg.Client): Promise<Row> {
    const p = await seedGatePlan(c, U, AGENT);
    const run = await seedGateRun(c, U, { agentId: AGENT, planId: p.planId });
    return (await finishGate(c, U, run, facts())) as unknown as Row;
  }
  const shipped = { ready: true, mode: 'push-only', gate: { state: 'passed' } };

  it('answers as before with no setting', () =>
    oldTx(async (c) => {
      const res = await finish(c);
      expect(res).toMatchObject({ ...shipped, required: false, force_with_lease: false });
      expect(Object.keys(res).sort()).toEqual([
        'force_with_lease',
        'gate',
        'mode',
        'plan',
        'ready',
        'required',
      ]);
    }));

  it('takes user-level require_gate and force_with_lease for an agent without a row', () =>
    oldTx(async (c) => {
      await put(c, ['user', '', { require_gate: true, force_with_lease: true }]);
      const res = await finish(c);
      expect(res).toMatchObject({ ...shipped, required: true, force_with_lease: true });
    }));

  it('lets an agent row false win over user-level true for both', () =>
    oldTx(async (c) => {
      await put(c, ['user', '', { require_gate: true, force_with_lease: true }]);
      await put(c, ['agent', AGENT, { require_gate: false, force_with_lease: false }]);
      const res = await finish(c);
      expect(res).toMatchObject({ ...shipped, required: false, force_with_lease: false });
    }));
});
