import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import { asTenant, dbUrl, fixture, randomUlid, reapplyMigrationSql } from './__fixtures__/db.js';
import {
  asOwner,
  asRole,
  callPlan,
  createArgs,
  expectRefused,
  type PlanArgs,
  planTx,
  readPlanTasks,
  seedTask,
  setTaskStatus,
  taskItem,
} from './__fixtures__/plan.js';
import {
  callRun,
  callRuntime,
  readRuns,
  REPO_KEY,
  REPO_PATH,
  seedCheck,
  seedRunning,
} from './__fixtures__/repo-checks.js';

/**
 * 0212: the verify request, the self-run record, the zero-check finish and the pull request
 * follow-up read runtime.dev_setting. Each test switches the store's mirror to the old tables off
 * first, so a function still reading an old table would see no setting and fail here.
 */
const MIGRATION_FILE = '0212_runs_and_follow_up_by_setting.sql';
const U = fixture('RFA');
const AGENT = fixture('RFB');
const SHA = 'b'.repeat(40);
const PR_URL = 'https://git.example.org/team/app/pull/7';
const PUT_SQL = "SELECT runtime.dev_setting_put($1, $2, $3::jsonb, '[]'::jsonb)";
const NO_MIRROR = 'ALTER TABLE runtime.dev_setting DISABLE TRIGGER dev_setting_mirror_out';
const CRON_15 = '*/15 * * * *';
const CRON_30 = '*/30 * * * *';
const CRON_60 = '0 * * * *';
/** The functions that may still name an old settings table for the one-release mirror window. */
const OLD_TABLE_FUNCTIONS = [
  'dev_setting_mirror_row',
  'dev_setting_mirror_put',
  'dev_setting_mirror_out',
  'dev_agent_setting_mirror_in',
  'repo_setting_mirror_in',
  'dev_user_setting_mirror_in',
  'purge_user_dev_settings',
  'repo_setting_set',
  'dev_agent_setting_set',
  'dev_user_setting_set',
];
const OLD_TABLE_SQL = `SELECT n.nspname || '.' || p.proname AS fn
  FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('runtime', 'policy', 'scheduling')
    AND p.prosrc ~ 'runtime\\.(dev_agent_setting|repo_setting|dev_user_setting)\\M'
    AND NOT (n.nspname = 'runtime' AND p.proname = ANY ($1::text[]))
  ORDER BY 1`;

type Row = Record<string, unknown>;
interface Lead {
  lead: string;
  id: string;
}

/** Writes settings of one scope through the Platform API's function, into the store only. */
async function put(c: pg.Client, scope: 'user' | 'repo', set: PlanArgs): Promise<void> {
  await asOwner(c, U, NO_MIRROR);
  await asRole(c, 'platform_api_plans', U);
  await c.query(PUT_SQL, [scope, scope === 'repo' ? REPO_KEY : '', JSON.stringify(set)]);
}

/** The user and the agent in the registry: the routine's WITH CHECK reads registry.agent. */
async function register(c: pg.Client): Promise<void> {
  await c.query('RESET ROLE');
  await asTenant(c, U);
  await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [U, `rf-${U}`]);
  const sql = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
  await c.query(sql, [AGENT, U]);
}

/** A plan of AGENT on `repoKey` with t1 started (and t2 open in wave 2), and the lead's task. */
async function started(c: pg.Client, repoKey = REPO_KEY): Promise<Lead> {
  const lead = await seedTask(c, U, AGENT);
  const args = createArgs({ repo_key: repoKey, branch: 'feature/x' });
  const { plan } = await callPlan(c, U, 'create', lead, args);
  await callPlan(c, U, 'task_set', lead, { plan: plan.id, op: 'start', ids: ['t1'] });
  return { lead, id: plan.id };
}

/** A plan of AGENT on `repoKey` made ready to ship in mode pr. */
async function ready(c: pg.Client, repoKey = REPO_KEY): Promise<Lead> {
  const lead = await seedTask(c, U, AGENT);
  const args = createArgs({ repo_key: repoKey, tasks: [taskItem('t1')], branch: 'feature/x' });
  const { plan } = await callPlan(c, U, 'create', lead, args);
  await setTaskStatus(c, U, plan.id, 't1', 'done');
  await callPlan(c, U, 'ship', lead, { plan: plan.id, has_pr_tool: true });
  return { lead, id: plan.id };
}

/** Ships a ready plan with its pull request. */
async function ship(c: pg.Client, p: Lead): Promise<void> {
  const res = await callPlan(c, U, 'ship', p.lead, { plan: p.id, result: { pr_url: PR_URL } });
  expect(res.plan.status).toBe('shipped');
}

/** The follow-up routines of a plan, as their owner. */
async function routines(c: pg.Client, planId: string): Promise<Row[]> {
  await asRole(c, 'scheduling_owner', U);
  const sql = `SELECT *, ends_at - now() AS left_for FROM scheduling.routine WHERE plan_id = $1`;
  return (await c.query(sql, [planId])).rows;
}

/** The cron of the one routine of a plan shipped under `minutes` (none: no setting). */
async function cronFor(c: pg.Client, repoKey: string, minutes?: unknown): Promise<unknown> {
  if (minutes !== undefined) await put(c, 'user', { follow_up_minutes: minutes });
  const p = await ready(c, repoKey);
  await ship(c, p);
  const rows = await routines(c, p.id);
  expect(rows).toHaveLength(1);
  return rows[0]!['cron'];
}

/** The p_args of a passing self-run verify of the whole plan. */
const selfRun = (p: Lead): PlanArgs => ({
  plan: p.id,
  scope: 'plan',
  commit: SHA,
  checks: [{ command: 'pnpm test', exit_code: 0 }],
});

/** Finishes a running zero-check verify run of wave 1 over t1 with no results. */
async function finishZero(c: pg.Client, repoKey: string): Promise<Row> {
  const p = await started(c, repoKey);
  const run = randomUlid();
  const ids = { id: run, agentId: AGENT, planId: p.id };
  await seedRunning(c, U, ids, { args: { no_checks: true }, task_ids: ['t1'] });
  const res = await callRuntime(c, U, 'verify_finish', [run, [], { unmerged_task_ids: [] }]);
  const statuses = (await readPlanTasks(c, U, p.id)).map((t) => t['status']);
  return { ...res, statuses };
}

describe.skipIf(!dbUrl)('runs and follow-up by setting (0212, integration)', () => {
  it('files a zero-check run for a repository set to no checks in the store', () =>
    planTx(async (c) => {
      await put(c, 'repo', { no_checks: true });
      await seedCheck(c, U);
      const p = await started(c);
      const args = { plan: p.id, scope: 'wave', wave: 1, repo_path: REPO_PATH };
      const res = await callRun<{ mode: string; run_id: string }>(
        c,
        U,
        'verify_request',
        p.lead,
        args,
      );
      expect(res.mode).toBe('runtime');
      const runs = await readRuns(c, U, p.id);
      expect(runs).toMatchObject([{ id: res.run_id, args: { no_checks: true }, task_ids: ['t1'] }]);
    }));

  it('records a self-run past an approved check only while the store says no checks', () =>
    planTx(async (c) => {
      await seedCheck(c, U);
      const p = await started(c);
      await put(c, 'repo', { no_checks: true });
      const out = await callPlan(c, U, 'record_checks', p.lead, selfRun(p));
      expect(out).toMatchObject({ passed: true, done: ['t1'] });
      await put(c, 'repo', { no_checks: false });
      const call = { fn: 'record_checks' as const, taskId: p.lead, args: selfRun(p) };
      await expectRefused(c, U, call, 'plan_checks_approved');
    }));

  it('passes a zero-check verify finish only for a repository the store sets to no checks', () =>
    planTx(async (c) => {
      await put(c, 'repo', { no_checks: true });
      const passed = await finishZero(c, REPO_KEY);
      expect(passed).toMatchObject({ passed: true, done: ['t1'], run_passed: true });
      expect(passed['statuses']).toEqual(['done', 'open']);
      const failed = await finishZero(c, 'git.example.org/team/two');
      expect(failed).toMatchObject({ run_passed: false });
      expect(failed['statuses']).toEqual(['started', 'open']);
    }));

  it('files no routine for a pr ship when the follow-up is off in the store', () =>
    planTx(async (c) => {
      await register(c);
      await put(c, 'user', { follow_up: false });
      const p = await ready(c);
      await ship(c, p);
      expect(await routines(c, p.id)).toEqual([]);
    }));

  it('builds the cron from follow_up_minutes, a stored 20 as the 30-minute cron', () =>
    planTx(async (c) => {
      await register(c);
      expect(await cronFor(c, 'git.example.org/team/a')).toBe(CRON_30);
      expect(await cronFor(c, 'git.example.org/team/b', 15)).toBe(CRON_15);
      expect(await cronFor(c, 'git.example.org/team/c', 60)).toBe(CRON_60);
      expect(await cronFor(c, 'git.example.org/team/d', 20)).toBe(CRON_30);
    }));

  it('ends the routine follow_up_days ahead', () =>
    planTx(async (c) => {
      await register(c);
      await put(c, 'user', { follow_up_days: 3 });
      const p = await ready(c);
      await ship(c, p);
      expect(await routines(c, p.id)).toMatchObject([{ enabled: true, left_for: { days: 3 } }]);
    }));

  it('re-enables the same routine with the new cron on a second ship', () =>
    planTx(async (c) => {
      await register(c);
      const p = await ready(c);
      await ship(c, p);
      const [first] = await routines(c, p.id);
      await callPlan(c, U, 'pr_report', p.lead, {
        plan: p.id,
        pr: { state: 'closed', checks: 'none' },
      });
      await put(c, 'user', { follow_up_minutes: 60 });
      await callPlan(c, U, 'state', p.lead, { plan: p.id, to: 'reopen' });
      await callPlan(c, U, 'ship', p.lead, { plan: p.id, has_pr_tool: true });
      await ship(c, p);
      const rows = await routines(c, p.id);
      expect(rows).toMatchObject([{ id: first!['id'], enabled: true, cron: CRON_60 }]);
      expect(rows[0]!['ends_at']).toEqual(first!['ends_at']);
    }));

  it('keeps the four-argument ensure working with the 30-minute cron', () =>
    planTx(async (c) => {
      await register(c);
      const p = await ready(c);
      await asRole(c, 'runtime_owner', U);
      const sql = 'SELECT scheduling.plan_follow_up_ensure($1, $2, $3, 7) AS r';
      const res = await c.query<{ r: boolean }>(sql, [p.id, AGENT, 'team/app']);
      expect(res.rows[0]?.r).toBe(true);
      const rows = await routines(c, p.id);
      expect(rows).toMatchObject([{ enabled: true, cron: CRON_30, left_for: { days: 7 } }]);
    }));

  it('leaves no SQL function but the mirror window reading an old settings table', () =>
    planTx(async (c) => {
      const rows = (await c.query<{ fn: string }>(OLD_TABLE_SQL, [OLD_TABLE_FUNCTIONS])).rows;
      expect(rows.map((r) => r.fn)).toEqual([]);
    }));

  it('re-applies twice in one transaction and still follows up at the stored cadence', () =>
    planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      await register(c);
      expect(await cronFor(c, REPO_KEY, 15)).toBe(CRON_15);
    }));
});
