import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  dbUrl,
  expectDenied,
  fixture,
  PG_INSUFFICIENT_PRIVILEGE,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { oldDevSettingsTx } from './__fixtures__/old-dev-settings.js';
import {
  asOwner,
  asRole,
  callPlan,
  createArgs,
  type PlanArgs,
  planTx,
  readPlanTasks,
  seedSubAgent,
  seedTask,
  seedWorkspaceSubAgent,
  setTaskStatus,
  taskItem,
} from './__fixtures__/plan.js';
import {
  callRun,
  expectRunRefused,
  readRuns,
  REPO_PATH,
  type RunFn,
  seedCheck,
  seedProposal,
  seedRepoSetting,
  seedResult,
  seedRun,
} from './__fixtures__/repo-checks.js';

const MIGRATION_FILE = '0193_plan_run_requests.sql';
const U = fixture('SA');
const OTHER_USER = fixture('SB');
const AGENT = fixture('SC');
const OTHER_AGENT = fixture('SD');
const KEPT_RUNS = 20;
const long = (n: number): string => 'x'.repeat(n);

interface Plan {
  task: string;
  id: string;
}

type Call = { fn: RunFn; taskId: string; args: PlanArgs };

/**
 * Creates a plan of AGENT (on branch `feature/x` unless `branch` is null): t1, t2 and t4 in wave
 * 1, t3 in wave 2. t1 and t2 are started, t3 is set started as the owner, t4 stays open.
 */
async function start(
  c: pg.Client,
  opts: { branch?: string | null; taint?: string[] } = {},
): Promise<Plan> {
  const task = await seedTask(c, U, AGENT, opts.taint ?? []);
  const tasks = [taskItem('t1'), taskItem('t2'), taskItem('t3', { wave: 2 }), taskItem('t4')];
  const branch = opts.branch === undefined ? 'feature/x' : opts.branch;
  const args = createArgs({ tasks, ...(branch === null ? {} : { branch }) });
  const res = await callPlan(c, U, 'create', task, args);
  await callPlan(c, U, 'task_set', task, { plan: res.plan.id, op: 'start', ids: ['t1', 't2'] });
  await setTaskStatus(c, U, res.plan.id, 't3', 'started');
  return { task, id: res.plan.id };
}

const verify = (plan: Plan, extra: PlanArgs = {}): Call => ({
  fn: 'verify_request',
  taskId: plan.task,
  args: { plan: plan.id, scope: 'wave', wave: 1, repo_path: REPO_PATH, ...extra },
});

const check = (id: string, extra: PlanArgs = {}): PlanArgs => ({
  id,
  tier: 'fast',
  command: 'pnpm test',
  ...extra,
});

const propose = (plan: Plan, checks: unknown, extra: PlanArgs = {}): Call => ({
  fn: 'checks_request',
  taskId: plan.task,
  args: { plan: plan.id, repo_path: REPO_PATH, checks, ...extra },
});

const call = <T = Record<string, unknown>>(c: pg.Client, x: Call, tainted = false): Promise<T> =>
  callRun<T>(c, U, x.fn, x.taskId, x.args, tainted);

const count = async (c: pg.Client, table: string, planId: string): Promise<number> => {
  const sql = `SELECT count(*)::int AS n FROM runtime.${table} WHERE plan_id = $1`;
  return (await asOwner<{ n: number }>(c, U, sql, [planId]))[0]!.n;
};

/** Sets every live run of the plan to `state` as the owner. */
const finish = (c: pg.Client, planId: string, state = 'passed'): Promise<unknown> =>
  asOwner(
    c,
    U,
    `UPDATE runtime.verify_run SET state = $2 WHERE plan_id = $1
       AND state IN ('requested', 'running')`,
    [planId, state],
  );

describe.skipIf(!dbUrl)('plan run requests (0193, integration)', () => {
  it('answers self and writes nothing when the repository has no check or proposal', () =>
    planTx(async (c) => {
      const plan = await start(c);
      await seedProposal(c, U, AGENT, { state: 'rejected' });
      await seedCheck(c, U, { repo_key: 'git.example.org/team/other' });
      await seedRepoSetting(c, U, false);
      expect(await call(c, verify(plan, { repo_path: 'bad' }))).toEqual({ mode: 'self' });
      expect(await count(c, 'verify_run', plan.id)).toBe(0);
      expect(await count(c, 'plan_check', plan.id)).toBe(0);
    }));

  it('files a zero-check run when the user set no checks, and changes no task', () =>
    planTx(async (c) => {
      const plan = await start(c, { branch: null });
      await seedRepoSetting(c, U);
      await seedCheck(c, U);
      const res = await call<{ mode: string; run_id: string }>(c, verify(plan));
      expect(res.mode).toBe('runtime');
      const runs = await readRuns(c, U, plan.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        id: res.run_id,
        user_id: U,
        agent_id: AGENT,
        kind: 'verify',
        scope: 'wave',
        wave: 1,
        repo_path: REPO_PATH,
        state: 'requested',
        args: { no_checks: true },
        requested_task_id: plan.task,
        task_ids: ['t1', 't2'],
        tainted: false,
        commit_sha: null,
      });
      expect(runs[0]!['rerun_id']).toMatch(/^[0-9A-Z]{26}$/);
      expect(runs[0]!['rerun_id']).not.toBe(res.run_id);
      expect(await count(c, 'plan_check', plan.id)).toBe(0);
      const status = (await readPlanTasks(c, U, plan.id)).map((t) => t['status']);
      expect(status).toEqual(['started', 'started', 'started', 'open']);
    }));

  it('files a runtime run for any approved check, switched off or slow only, never self', () =>
    planTx(async (c) => {
      const plan = await start(c);
      await seedCheck(c, U, { tier: 'slow', enabled: false, timeout_s: 3600 });
      await seedProposal(c, U, AGENT);
      expect(await call(c, verify(plan))).toMatchObject({ mode: 'runtime' });
      await finish(c, plan.id);
      const res = await call<{ run_id: string }>(c, verify(plan, { scope: 'plan', wave: 7 }));
      const run = (await readRuns(c, U, plan.id)).find((r) => r['id'] === res.run_id)!;
      expect(run).toMatchObject({ scope: 'plan', wave: null });
      expect(run['args']).toEqual({});
      expect(run['task_ids']).toEqual(['t1', 't2', 't3']);
      expect(await count(c, 'plan_check', plan.id)).toBe(0);
    }));

  it('refuses while only a pending proposal exists', () =>
    planTx(async (c) => {
      const plan = await start(c);
      await seedProposal(c, U, AGENT);
      await expectRunRefused(c, U, verify(plan), 'plan_checks_pending');
      expect(await count(c, 'verify_run', plan.id)).toBe(0);
    }));

  it('refuses a bad scope, a bad repo_path and a plan without a branch', () =>
    planTx(async (c) => {
      const plan = await start(c, { branch: null });
      for (const bad of [{ scope: 'all' }, { wave: 9 }, { wave: '1' }, { scope: undefined }]) {
        await expectRunRefused(c, U, verify(plan, bad), 'plan_invalid');
      }
      await seedCheck(c, U);
      const paths = ['/abs/app', '~/', '~/a/../b', '~/a/./b', '~/a//b', '~/a b', '~/a:b', '~/a,b'];
      for (const repo_path of [...paths, '~/a\\b', `~/${long(1023)}`, `~/${'é'.repeat(512)}`, 7]) {
        await expectRunRefused(c, U, verify(plan, { repo_path }), 'plan_repo_path');
      }
      await expectRunRefused(c, U, verify(plan, { repo_path: undefined }), 'plan_repo_path');
      await expectRunRefused(c, U, verify(plan), 'plan_no_branch');
      expect(await count(c, 'verify_run', plan.id)).toBe(0);
      await asOwner(c, U, "UPDATE runtime.plan SET branch = 'b' WHERE id = $1", [plan.id]);
      expect(await call(c, verify(plan, { repo_path: `~/${long(1022)}` }))).toMatchObject({
        mode: 'runtime',
      });
    }));

  it('refuses an unmerged sub-agent branch before any row is written', () =>
    planTx(async (c) => {
      const plan = await start(c);
      await seedRepoSetting(c, U);
      const row = { planId: plan.id, planTaskId: 't1', state: 'ready', createdAt: '2020-01-01' };
      await seedWorkspaceSubAgent(c, U, AGENT, row);
      await expectRunRefused(c, U, verify(plan, { repo_path: 'bad' }), 'plan_branch_unmerged');
      expect(await count(c, 'verify_run', plan.id)).toBe(0);
      expect(await count(c, 'plan_check', plan.id)).toBe(0);
    }));

  it('is for the lead of an open plan of the caller, for both requests', () =>
    planTx(async (c) => {
      const plan = await start(c);
      await seedCheck(c, U);
      const sub = await seedSubAgent(c, U, AGENT, { planId: plan.id, planTaskId: 't1' });
      const reviewer = await seedSubAgent(c, U, AGENT, { planId: plan.id, reviewId: randomUlid() });
      const otherAgent = await seedTask(c, U, OTHER_AGENT);
      const otherUser = await seedTask(c, OTHER_USER, AGENT);
      for (const x of [verify(plan), propose(plan, [check('unit')])]) {
        await expectRunRefused(c, U, { ...x, taskId: sub }, 'plan_lead_only');
        await expectRunRefused(c, U, { ...x, taskId: reviewer }, 'plan_lead_only');
        await expectRunRefused(c, U, { ...x, taskId: otherAgent }, 'plan_not_found');
        await expectRunRefused(c, OTHER_USER, { ...x, taskId: otherUser }, 'plan_not_found');
        await expectRunRefused(c, '', x, 'plan_task_unknown');
        await expectRunRefused(c, U, { ...x, args: { ...x.args, plan: 'x' } }, 'plan_invalid');
      }
      await asOwner(c, U, "UPDATE runtime.plan SET status = 'paused' WHERE id = $1", [plan.id]);
      await expectRunRefused(c, U, verify(plan), 'plan_not_open');
      await expectRunRefused(c, U, propose(plan, [check('unit')]), 'plan_not_open');
      expect(await count(c, 'verify_run', plan.id)).toBe(0);
    }));

  it('refuses a second request while one is live and loses a run left 8 hours', () =>
    planTx(async (c) => {
      const plan = await start(c);
      await seedCheck(c, U);
      const first = await call<{ run_id: string }>(c, verify(plan));
      await expectRunRefused(c, U, propose(plan, [check('unit')]), 'plan_run_active');
      const age = (h: number): Promise<unknown> =>
        asOwner(
          c,
          U,
          `UPDATE runtime.verify_run SET state = 'running', created_at = now() - $2::interval
             WHERE id = $1`,
          [first.run_id, `${h} hours`],
        );
      await age(7);
      await expectRunRefused(c, U, verify(plan), 'plan_run_active');
      await age(9);
      const second = await call<{ run_id: string }>(c, verify(plan));
      const runs = await readRuns(c, U, plan.id);
      expect(runs.map((r) => [r['id'], r['state'], r['error']])).toEqual([
        [first.run_id, 'lost', 'expired'],
        [second.run_id, 'requested', null],
      ]);
      expect(runs[0]!['finished_at']).not.toBeNull();
    }));

  it('keeps the newest 20 finished runs and deletes an older one with its results', () =>
    planTx(async (c) => {
      const plan = await start(c);
      await seedRepoSetting(c, U);
      const ids: string[] = [];
      for (let i = 0; i <= KEPT_RUNS; i += 1) {
        const created_at = new Date(Date.UTC(2020, 0, 1 + i)).toISOString();
        const id = randomUlid();
        ids.push(id);
        await seedRun(c, U, { id, agentId: AGENT, planId: plan.id }, { created_at });
      }
      await seedResult(c, U, ids[0]!);
      const res = await call<{ run_id: string }>(c, verify(plan));
      const left = (await readRuns(c, U, plan.id)).map((r) => r['id']);
      expect(left).toEqual([...ids.slice(1), res.run_id]);
      const results = 'SELECT count(*)::int AS n FROM runtime.verify_result WHERE run_id = $1';
      expect(await asOwner(c, U, results, [ids[0]])).toEqual([{ n: 0 }]);
    }));

  it('marks the run tainted when the task or the call is', () =>
    planTx(async (c) => {
      const plan = await start(c, { taint: ['web'] });
      await seedCheck(c, U);
      await call(c, verify(plan));
      await asOwner(c, U, "UPDATE runtime.plan SET status = 'abandoned' WHERE id = $1", [plan.id]);
      const clean = await start(c);
      await call(c, verify(clean), true);
      expect((await readRuns(c, U, plan.id)).map((r) => r['tainted'])).toEqual([true]);
      expect((await readRuns(c, U, clean.id)).map((r) => r['tainted'])).toEqual([true]);
    }));

  it('files a resolve run of the proposed checks with timeouts defaulted by tier', () =>
    planTx(async (c) => {
      const plan = await start(c);
      const checks = [
        check('setup', { tier: 'setup', command: 'pnpm install' }),
        check('unit', { paths: ['src/'], affected_command: null, report_path: 'out/r.xml' }),
        check('e2e', { tier: 'slow', timeout_s: 7200, affected_command: 'pnpm e2e --changed' }),
      ];
      const res = await call<{ run_id: string }>(c, propose(plan, checks));
      expect(Object.keys(res)).toEqual(['run_id']);
      const runs = await readRuns(c, U, plan.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        id: res.run_id,
        kind: 'resolve',
        scope: null,
        wave: null,
        repo_path: REPO_PATH,
        state: 'requested',
        task_ids: [],
        requested_task_id: plan.task,
        args: [{ ...checks[0], timeout_s: 900 }, { ...checks[1], timeout_s: 600 }, checks[2]],
      });
    }));

  it('refuses proposed checks out of shape or over a count', () =>
    planTx(async (c) => {
      const plan = await start(c);
      const many = Array.from({ length: 17 }, (_, i) => check(`c${i}`));
      await expectRunRefused(c, U, propose(plan, many), 'plan_cap');
      const setups = [check('s1', { tier: 'setup' }), check('s2', { tier: 'setup' })];
      await expectRunRefused(c, U, propose(plan, setups), 'plan_cap');
      const bad: unknown[] = [
        [],
        {},
        [check('unit'), check('unit')],
        [check('a'), { ...check('b'), timeout_s: 600 }],
        [check('unit', { command: long(1001) })],
        [check('unit', { report_path: 'out/../r.xml' })],
        [check('unit', { report_path: '/out/r.xml' })],
        [check('unit', { paths: Array.from({ length: 33 }, () => 'a') })],
        [check('unit', { paths: [long(301)] })],
        [check('unit', { affected_command: long(1001) })],
        [check('unit', { timeout_s: 7201 })],
        [check('unit', { timeout_s: 0 })],
        [check('unit', { tier: 'medium' })],
        [check('Unit')],
        [check('unit', { script: 'echo hi' })],
        [{ id: 'unit', tier: 'fast' }],
      ];
      for (const checks of bad) {
        await expectRunRefused(c, U, propose(plan, checks), 'plan_invalid');
      }
      await expectRunRefused(
        c,
        U,
        propose(plan, [check('unit')], { repo_path: '~/a/..' }),
        'plan_repo_path',
      );
      expect(await count(c, 'verify_run', plan.id)).toBe(0);
      const ok = Array.from({ length: 16 }, (_, i) => check(`c${i}`, { command: long(1000 - i) }));
      expect(await call(c, propose(plan, ok))).toHaveProperty('run_id');
    }));

  it('lets only agent_worker_plan execute the requests and nobody the helpers', () =>
    planTx(async (c) => {
      const plan = await start(c);
      const args = [plan.task, JSON.stringify({ plan: plan.id }), false];
      for (const role of ['runtime_service', 'platform_api_plans']) {
        await asRole(c, role, U);
        for (const fn of ['plan_verify_request', 'plan_checks_request']) {
          const sql = `SELECT runtime.${fn}($1, $2::jsonb, $3)`;
          await expectDenied(c, sql, args, PG_INSUFFICIENT_PRIVILEGE);
        }
      }
      for (const role of ['agent_worker_plan', 'runtime_service']) {
        await asRole(c, role, U);
        const helpers = [
          'SELECT runtime.plan_repo_path_ok(\'"~/a"\')',
          "SELECT runtime.plan_run_check_ok('{}')",
          'SELECT runtime.plan_run_new(NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)',
        ];
        for (const sql of helpers) await expectDenied(c, sql, [], PG_INSUFFICIENT_PRIVILEGE);
      }
    }));

  it('re-applies twice in one transaction', () =>
    oldDevSettingsTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      const plan = await start(c);
      expect(await call(c, verify(plan))).toEqual({ mode: 'self' });
    }));
});
