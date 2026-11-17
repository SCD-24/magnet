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
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { planTx } from './__fixtures__/plan.js';

const PLAN_FILE = '0177_plan_store.sql';
const PG_CHECK_VIOLATION = '23514';
const PG_NOT_NULL_VIOLATION = '23502';
const PG_FK_VIOLATION = '23503';
const SHA = 'a'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const MAP_MAX = 65536;
const U = fixture('PA');
const OTHER = fixture('PB');
const AGENT = fixture('PC');
const OTHER_AGENT = fixture('PD');
const PURGE_SQL = 'SELECT runtime.purge_agent_plans($1) AS n';

type Row = Record<string, unknown>;

/** Sets the tenant and switches the transaction `c` to `role`. */
async function as(c: pg.Client, role: string, user: string): Promise<void> {
  await asTenant(c, user);
  await c.query('RESET ROLE');
  await c.query(`SET LOCAL ROLE ${role}`);
}

/** The INSERT statement and parameters for `row` into runtime.`table`. */
function insertSql(table: string, row: Row): [string, unknown[]] {
  const cols = Object.keys(row);
  const params = cols.map((_, i) => `$${i + 1}`).join(', ');
  return [
    `INSERT INTO runtime.${table} (${cols.join(', ')}) VALUES (${params})`,
    Object.values(row),
  ];
}

/** Inserts `row` into runtime.`table`. */
async function insert(c: pg.Client, table: string, row: Row): Promise<void> {
  const [sql, params] = insertSql(table, row);
  await c.query(sql, params);
}

/** Expects the insert of `row` into runtime.`table` to fail with `code`. */
async function expectInsertRefused(
  c: pg.Client,
  table: string,
  row: Row,
  code: string,
): Promise<void> {
  const [sql, params] = insertSql(table, row);
  await expectDenied(c, sql, params, code);
}

/** A plan row for `user`; `extra` overrides or adds columns. */
function planRow(user: string, extra: Row = {}): Row {
  return {
    id: randomUlid(),
    user_id: user,
    agent_id: AGENT,
    repo_key: 'repo-1',
    repo_label: 'Repo 1',
    request: 'Fix the parser.',
    goal: 'The parser accepts empty input.',
    ...extra,
  };
}

/** Inserts a plan for `user` and returns its id. */
async function addPlan(c: pg.Client, user: string, extra: Row = {}): Promise<string> {
  const row = planRow(user, extra);
  await insert(c, 'plan', row);
  return row['id'] as string;
}

/** A plan_task row of `plan` with id `id`. */
function taskRow(user: string, plan: string, id = 't1', extra: Row = {}): Row {
  const base = { plan_id: plan, id, user_id: user, wave: 1, position: 0, title: 'T' };
  return { ...base, brief: 'B', done_when: 'D', ...extra };
}

/** A plan_review row of `plan`. */
function reviewRow(user: string, plan: string, extra: Row = {}): Row {
  const base = { id: randomUlid(), plan_id: plan, user_id: user };
  return { ...base, commit_sha: SHA, base_sha: BASE_SHA, ...extra };
}

/** Child rows of every kind for `plan`, keyed by table, in insert order. */
function childRows(user: string, plan: string): [string, Row][] {
  const review = reviewRow(user, plan);
  return [
    ['plan_task', taskRow(user, plan)],
    ['plan_attempt', { plan_id: plan, task_id: 't1', n: 1, user_id: user, cause: 'blocked' }],
    ['plan_link', { plan_id: plan, task_id: randomUlid(), user_id: user, role: 'lead' }],
    ['plan_check', checkRow(user, plan)],
    ['plan_review', review],
    ['plan_finding', findingRow(user, plan, review['id'] as string)],
    ['plan_note', { id: randomUlid(), plan_id: plan, user_id: user, kind: 'note', text: 'n' }],
  ];
}

/** A plan_check row of `plan`. */
function checkRow(user: string, plan: string): Row {
  const base = { id: randomUlid(), plan_id: plan, user_id: user, scope: 'plan' };
  return { ...base, commit_sha: SHA, command: 'pnpm test', exit_code: 0, source: 'self' };
}

/** A plan_finding row of `review` in `plan`. */
function findingRow(user: string, plan: string, review: string): Row {
  return {
    id: randomUlid(),
    plan_id: plan,
    user_id: user,
    review_id: review,
    severity: 'minor',
    text: 'x',
  };
}

/** Row counts of `table` for `plan`. */
async function countOf(c: pg.Client, table: string, plan: string): Promise<number> {
  const res = await c.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM runtime.${table} WHERE plan_id = $1`,
    [plan],
  );
  return res.rows[0]?.n ?? -1;
}

/** Count of `sql` rows (a `SELECT count(*)::int AS n` query). */
async function count(c: pg.Client, sql: string, params: unknown[]): Promise<number> {
  return (await c.query<{ n: number }>(sql, params)).rows[0]?.n ?? -1;
}

describe.skipIf(!dbUrl)('runtime plan store (0177, integration)', () => {
  it('isolates plan, plan_task, plan_note and repo_map by tenant', async () => {
    await planTx(async (c) => {
      await as(c, 'runtime_owner', U);
      const plan = await addPlan(c, U);
      await insert(c, 'plan_task', taskRow(U, plan));
      await insert(c, 'plan_note', {
        id: randomUlid(),
        plan_id: plan,
        user_id: U,
        kind: 'note',
        text: 'n',
      });
      await insert(c, 'repo_map', { user_id: U, agent_id: AGENT, repo_key: 'repo-1', map: 'm' });
      await asTenant(c, OTHER);
      for (const table of ['plan', 'plan_task', 'plan_note', 'repo_map']) {
        expect(await count(c, `SELECT count(*)::int AS n FROM runtime.${table}`, [])).toBe(0);
      }
      const upd = await c.query("UPDATE runtime.plan SET goal = 'g' WHERE id = $1", [plan]);
      expect(upd.rowCount).toBe(0);
      const del = await c.query('DELETE FROM runtime.repo_map WHERE user_id = $1', [U]);
      expect(del.rowCount).toBe(0);
      await expectInsertRefused(c, 'plan', planRow(U), PG_INSUFFICIENT_PRIVILEGE);
      await expectInsertRefused(c, 'plan_task', taskRow(U, plan, 't2'), PG_INSUFFICIENT_PRIVILEGE);
      const note = { id: randomUlid(), plan_id: plan, user_id: U, kind: 'note', text: 'n' };
      await expectInsertRefused(c, 'plan_note', note, PG_INSUFFICIENT_PRIVILEGE);
      const map = { user_id: U, agent_id: OTHER_AGENT, repo_key: 'r', map: 'm' };
      await expectInsertRefused(c, 'repo_map', map, PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it('allows one open plan per user, agent and repository until it is shipped or abandoned', async () => {
    await planTx(async (c) => {
      await as(c, 'runtime_owner', U);
      const first = await addPlan(c, U);
      await expectInsertRefused(c, 'plan', planRow(U, { status: 'paused' }), PG_UNIQUE_VIOLATION);
      await c.query("UPDATE runtime.plan SET status = 'shipped' WHERE id = $1", [first]);
      const second = await addPlan(c, U);
      await expectInsertRefused(c, 'plan', planRow(U), PG_UNIQUE_VIOLATION);
      await c.query("UPDATE runtime.plan SET status = 'abandoned' WHERE id = $1", [second]);
      await addPlan(c, U);
      await addPlan(c, U, { agent_id: OTHER_AGENT });
    });
  });

  it('refuses out-of-range values through CHECK constraints', async () => {
    await planTx(async (c) => {
      await as(c, 'runtime_owner', U);
      const plan = await addPlan(c, U);
      const refused: [string, Row][] = [
        ['plan', planRow(U, { repo_key: 'r2', status: 'done' })],
        ['plan', planRow(U, { repo_key: 'r3', base_sha: 'a'.repeat(39) })],
        ['plan', planRow(U, { repo_key: 'r4', pr_url: 'http://example.org/x' })],
        ['plan', planRow(U, { repo_key: 'r5', pr_url: 'javascript:x' })],
        ['plan_task', taskRow(U, plan, 't0', { wave: 0 })],
        ['plan_task', taskRow(U, plan, 't9', { wave: 9 })],
        ['repo_map', { user_id: U, agent_id: AGENT, repo_key: 'r', map: 'm'.repeat(MAP_MAX + 1) }],
        ['plan_note', { id: randomUlid(), plan_id: plan, user_id: U, kind: 'decision', text: 'd' }],
      ];
      for (const [table, row] of refused) {
        await expectInsertRefused(c, table, row, PG_CHECK_VIOLATION);
      }
      await addPlan(c, U, { repo_key: 'r6', pr_url: 'https://example.org/x' });
      await insert(c, 'repo_map', {
        user_id: U,
        agent_id: AGENT,
        repo_key: 'r',
        map: 'm'.repeat(MAP_MAX),
      });
    });
  });

  it('defaults tainted to false and refuses an explicit NULL', async () => {
    await planTx(async (c) => {
      await as(c, 'runtime_owner', U);
      const plan = await addPlan(c, U);
      const review = reviewRow(U, plan);
      await insert(c, 'plan_review', review);
      const rows: [string, () => Row][] = [
        ['plan_check', () => checkRow(U, plan)],
        ['plan_review', () => reviewRow(U, plan)],
        ['plan_finding', () => findingRow(U, plan, review['id'] as string)],
        [
          'plan_note',
          () => ({ id: randomUlid(), plan_id: plan, user_id: U, kind: 'note', text: 'n' }),
        ],
      ];
      for (const [table, make] of rows) {
        const row = make();
        await insert(c, table, row);
        const res = await c.query(`SELECT tainted FROM runtime.${table} WHERE id = $1`, [
          row['id'],
        ]);
        expect(res.rows).toEqual([{ tainted: false }]);
        await expectInsertRefused(c, table, { ...make(), tainted: null }, PG_NOT_NULL_VIOLATION);
      }
    });
  });

  it('refuses an attempt for an unknown task and a finding of another plan’s review', async () => {
    await planTx(async (c) => {
      await as(c, 'runtime_owner', U);
      const plan = await addPlan(c, U);
      const other = await addPlan(c, U, { repo_key: 'repo-2' });
      await insert(c, 'plan_task', taskRow(U, other, 't1'));
      const attempt = { plan_id: plan, task_id: 't1', n: 1, user_id: U, cause: 'other' };
      await expectInsertRefused(c, 'plan_attempt', attempt, PG_FK_VIOLATION);
      const review = reviewRow(U, other);
      await insert(c, 'plan_review', review);
      const finding = findingRow(U, plan, review['id'] as string);
      await expectInsertRefused(c, 'plan_finding', finding, PG_FK_VIOLATION);
    });
  });

  it('cascades a task delete to its attempts and a plan delete to every child', async () => {
    await planTx(async (c) => {
      await as(c, 'runtime_owner', U);
      const plan = await addPlan(c, U);
      const children = childRows(U, plan);
      for (const [table, row] of children) await insert(c, table, row);
      await c.query("DELETE FROM runtime.plan_task WHERE plan_id = $1 AND id = 't1'", [plan]);
      expect(await countOf(c, 'plan_attempt', plan)).toBe(0);
      expect(await countOf(c, 'plan_link', plan)).toBe(1);
      for (const [table, row] of children.slice(0, 2)) await insert(c, table, row);
      await c.query('DELETE FROM runtime.plan WHERE id = $1', [plan]);
      for (const [table] of children) expect(await countOf(c, table, plan)).toBe(0);
    });
  });

  it('gives agent_worker_plan no table access and runtime_service read-only access', async () => {
    await planTx(async (c) => {
      await as(c, 'agent_worker_plan', U);
      await expectDenied(c, 'SELECT 1 FROM runtime.plan', [], PG_INSUFFICIENT_PRIVILEGE);
      await expectInsertRefused(c, 'plan', planRow(U), PG_INSUFFICIENT_PRIVILEGE);
      await as(c, 'runtime_owner', U);
      const plan = await addPlan(c, U);
      await insert(c, 'plan_task', taskRow(U, plan));
      await as(c, 'runtime_service', U);
      expect(
        await count(c, 'SELECT count(*)::int AS n FROM runtime.plan WHERE id = $1', [plan]),
      ).toBe(1);
      expect(await countOf(c, 'plan_task', plan)).toBe(1);
      await expectInsertRefused(
        c,
        'plan',
        planRow(U, { repo_key: 'r2' }),
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectInsertRefused(c, 'plan_task', taskRow(U, plan, 't2'), PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it('purges one agent’s plans and repository maps in the current tenant only', async () => {
    await planTx(async (c) => {
      await as(c, 'runtime_owner', OTHER);
      const foreign = await addPlan(c, OTHER);
      await insert(c, 'repo_map', { user_id: OTHER, agent_id: AGENT, repo_key: 'r', map: 'm' });
      await as(c, 'runtime_owner', U);
      const plan = await addPlan(c, U, { status: 'shipped' });
      await addPlan(c, U);
      const kept = await addPlan(c, U, { agent_id: OTHER_AGENT });
      for (const [table, row] of childRows(U, plan)) await insert(c, table, row);
      await insert(c, 'repo_map', { user_id: U, agent_id: AGENT, repo_key: 'r', map: 'm' });
      await insert(c, 'repo_map', { user_id: U, agent_id: OTHER_AGENT, repo_key: 'r', map: 'm' });
      await as(c, 'runtime_service', U);
      expect((await c.query(PURGE_SQL, [AGENT])).rows).toEqual([{ n: 2 }]);
      expect((await c.query(PURGE_SQL, [AGENT])).rows).toEqual([{ n: 0 }]);
      await as(c, 'runtime_owner', U);
      const left = await c.query('SELECT id FROM runtime.plan');
      expect(left.rows).toEqual([{ id: kept }]);
      expect(await countOf(c, 'plan_note', plan)).toBe(0);
      const maps = await c.query('SELECT agent_id FROM runtime.repo_map');
      expect(maps.rows).toEqual([{ agent_id: OTHER_AGENT }]);
      await asTenant(c, OTHER);
      expect((await c.query('SELECT id FROM runtime.plan')).rows).toEqual([{ id: foreign }]);
      expect(await count(c, 'SELECT count(*)::int AS n FROM runtime.repo_map', [])).toBe(1);
      await as(c, 'agent_worker_plan', U);
      await expectDenied(c, PURGE_SQL, [AGENT], PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it('refuses a sub-agent with a plan task but no plan', async () => {
    await planTx(async (c) => {
      await as(c, 'runtime_service', U);
      const root = randomUlid();
      const row = {
        id: randomUlid(),
        user_id: U,
        agent_id: AGENT,
        parent_task_id: root,
        root_task_id: root,
        child_task_id: randomUlid(),
        depth: 1,
        name: 'n',
        brief: 'b',
        tools_ceiling: '[]',
        status: 'running',
        plan_task_id: 't1',
      };
      await expectInsertRefused(c, 'sub_agent', row, PG_CHECK_VIOLATION);
    });
  });

  it('re-applies cleanly on top of an already migrated database', async () => {
    await planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, PLAN_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });
});
