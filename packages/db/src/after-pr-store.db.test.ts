import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { asRole, planTx } from './__fixtures__/plan.js';

const MIGRATION_SQL = readFileSync(
  new URL('../../../db/migrations/0203_push_and_after_pr_store.sql', import.meta.url),
  'utf8',
);
const PG_CHECK_VIOLATION = '23514';
const AGENT = fixture('AP1');
const REPO = 'git.example.org/team/app';
const SHA = 'a'.repeat(40);
const SHA256 = 'b'.repeat(64);
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const PUSH_SQL = `INSERT INTO policy.observed_push (id, user_id, agent_id, repo_key, ref, old_sha, new_sha)
  VALUES ($1, $2, $3, $4, $5, $6, $7)`;
const SETTING_SQL = `INSERT INTO runtime.dev_user_setting (user_id, follow_up, follow_up_days)
  VALUES ($1, true, $2)`;
const PLAN_SQL = `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal,
  pr_state, ci_state, pr_head_sha, pr_summary, pr_checked_at)
  VALUES ($1, $2, $3, '${REPO}', 'app', 'r', 'g', $4, $5, $6, $7, now())`;
const ROUTINE_SQL = `INSERT INTO scheduling.routine (id, user_id, agent_id, name, kind, cron, prompt,
  plan_id, ends_at) VALUES ($1, $2, $3, 'r', 'schedule', '0 9 * * *', 'p', $4, now())`;

const push = (over: Partial<Record<'repo' | 'ref' | 'old' | 'new', string>> = {}): unknown[] => [
  randomUlid(),
  A,
  AGENT,
  over.repo ?? REPO,
  over.ref ?? 'refs/heads/main',
  over.old ?? SHA,
  over.new ?? SHA256,
];
const planArgs = (over: Partial<Record<'pr' | 'ci' | 'sha' | 'sum', string>> = {}): unknown[] => [
  randomUlid(),
  A,
  AGENT,
  over.pr ?? 'open',
  over.ci ?? 'pending',
  over.sha ?? SHA,
  over.sum ?? 's',
];

/** Creates user `id`. */
async function addUser(c: pg.Client, id: string): Promise<void> {
  await c.query('RESET ROLE');
  await asTenant(c, id);
  await c.query(USER_SQL, [id, `ap-${id}`]);
}

/** Counts the rows of `schema.table` as its owner under `user`. */
async function count(c: pg.Client, user: string, schema: string, table: string): Promise<number> {
  await asRole(c, schema === 'policy' ? 'policy_owner' : 'runtime_owner', user);
  const res = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${schema}.${table}`);
  return res.rows[0]?.n ?? -1;
}

describe.skipIf(!dbUrl)('push and after-PR store 0203 (integration)', () => {
  it('hides observed_push from every role but its owner, and from other tenants', async () => {
    await planTx(async (c) => {
      await asRole(c, 'policy_owner', A);
      await c.query(PUSH_SQL, push());
      expect(await count(c, A, 'policy', 'observed_push')).toBe(1);
      expect(await count(c, B, 'policy', 'observed_push')).toBe(0);
      for (const role of ['runtime_service', 'platform_api_reader', 'platform_api_plans']) {
        await asRole(c, role, A);
        await expectDenied(c, 'SELECT 1 FROM policy.observed_push', [], PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });

  it.each([
    ['empty repo_key', { repo: '' }],
    ['repo_key over 600', { repo: 'r'.repeat(601) }],
    ['empty ref', { ref: '' }],
    ['ref over 300', { ref: 'r'.repeat(301) }],
    ['old_sha not hex', { old: 'g'.repeat(40) }],
    ['new_sha upper case', { new: 'A'.repeat(40) }],
    ['new_sha of 41', { new: 'a'.repeat(41) }],
  ])('refuses an observed_push with %s', async (_name, over) => {
    await planTx(async (c) => {
      await asRole(c, 'policy_owner', A);
      await expectDenied(c, PUSH_SQL, push(over), PG_CHECK_VIOLATION);
    });
  });

  it('isolates dev_user_setting by tenant and lets only platform_api_plans read it', async () => {
    await planTx(async (c) => {
      for (const u of [A, B]) {
        await asRole(c, 'runtime_owner', u);
        await c.query(SETTING_SQL, [u, 7]);
      }
      await asRole(c, 'runtime_owner', A);
      await expectDenied(c, SETTING_SQL, [B, 7], PG_INSUFFICIENT_PRIVILEGE);
      await asRole(c, 'platform_api_plans', A);
      const rows = await c.query<{ user_id: string }>(
        'SELECT user_id FROM runtime.dev_user_setting',
      );
      expect(rows.rows.map((r) => r.user_id)).toEqual([A]);
      await expectDenied(c, SETTING_SQL, [A, 7], PG_INSUFFICIENT_PRIVILEGE);
      for (const role of ['runtime_service', 'platform_api_reader', 'agent_worker_plan']) {
        await asRole(c, role, A);
        await expectDenied(
          c,
          'SELECT 1 FROM runtime.dev_user_setting',
          [],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      }
    });
  });

  it('defaults dev_user_setting to on and 7 days, and checks the days 1..30', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      await c.query('INSERT INTO runtime.dev_user_setting (user_id) VALUES ($1)', [A]);
      const row = await c.query('SELECT follow_up, follow_up_days FROM runtime.dev_user_setting');
      expect(row.rows).toEqual([{ follow_up: true, follow_up_days: 7 }]);
      await c.query('DELETE FROM runtime.dev_user_setting');
      for (const days of [0, 31]) {
        await expectDenied(c, SETTING_SQL, [A, days], PG_CHECK_VIOLATION);
      }
      for (const days of [1, 30]) {
        await c.query('SAVEPOINT ok');
        await c.query(SETTING_SQL, [A, days]);
        await c.query('ROLLBACK TO ok');
      }
    });
  });

  it('stores the five pull request columns on a plan and refuses bad values', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      await c.query(PLAN_SQL, planArgs({ pr: 'merged', ci: 'none', sha: SHA256 }));
      const bad: Partial<Record<'pr' | 'ci' | 'sha' | 'sum', string>>[] = [
        { pr: 'draft' },
        { ci: 'running' },
        { sha: 'A'.repeat(40) },
        { sha: 'a'.repeat(39) },
        { sum: 's'.repeat(2001) },
      ];
      for (const over of bad) {
        await expectDenied(c, PLAN_SQL, planArgs(over), PG_CHECK_VIOLATION);
      }
      await c.query(
        PLAN_SQL.replace(REPO, 'git.example.org/team/other'),
        planArgs({ sum: 's'.repeat(2000) }),
      );
      const nulls = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM runtime.plan WHERE pr_state IS NULL`,
      );
      expect(nulls.rows[0]?.n).toBe(0);
    });
  });

  it('allows one routine per plan and any number without a plan', async () => {
    await planTx(async (c) => {
      await addUser(c, A);
      await c.query(AGENT_SQL, [AGENT, A]);
      const plan = randomUlid();
      await c.query(ROUTINE_SQL, [randomUlid(), A, AGENT, plan]);
      await expectDenied(c, ROUTINE_SQL, [randomUlid(), A, AGENT, plan], PG_UNIQUE_VIOLATION);
      await c.query(ROUTINE_SQL, [randomUlid(), A, AGENT, null]);
      await c.query(ROUTINE_SQL, [randomUlid(), A, AGENT, null]);
      const res = await c.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM scheduling.routine WHERE plan_id IS NULL AND user_id = $1',
        [A],
      );
      expect(res.rows[0]?.n).toBe(2);
    });
  });

  it('removes a deleted user’s observed_push and dev_user_setting rows only', async () => {
    await planTx(async (c) => {
      for (const u of [A, B]) {
        await addUser(c, u);
        await asRole(c, 'policy_owner', u);
        await c.query(PUSH_SQL, [randomUlid(), u, AGENT, REPO, 'refs/heads/x', SHA, SHA]);
        await asRole(c, 'runtime_owner', u);
        await c.query(SETTING_SQL, [u, 7]);
      }
      await c.query('RESET ROLE');
      await asTenant(c, A);
      await c.query('DELETE FROM registry."user" WHERE id = $1', [A]);
      const scope = await c.query<{ s: string }>(
        "SELECT current_setting('app.user_id', true) AS s",
      );
      expect(scope.rows[0]?.s).toBe(A);
      for (const [schema, table] of [
        ['policy', 'observed_push'],
        ['runtime', 'dev_user_setting'],
      ] as const) {
        expect(await count(c, A, schema, table)).toBe(0);
        expect(await count(c, B, schema, table)).toBe(1);
      }
    });
  });

  it('applies twice without changing anything', async () => {
    await planTx(async (c) => {
      await reapplyMigrationSql(c, MIGRATION_SQL);
      await reapplyMigrationSql(c, MIGRATION_SQL);
      const idx = await c.query(
        `SELECT 1 FROM pg_indexes WHERE indexname IN ('routine_plan_id_key', 'observed_push_ref_idx')`,
      );
      expect(idx.rowCount).toBe(2);
    });
  });
});
