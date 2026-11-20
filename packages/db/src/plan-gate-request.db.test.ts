import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  dbUrl,
  expectDenied,
  fixture,
  PG_INSUFFICIENT_PRIVILEGE,
  randomUlid,
} from './__fixtures__/db.js';
import {
  asOwner,
  asRole,
  callPlan,
  createArgs,
  PLAN_ROLE,
  type PlanArgs,
  planTx,
  seedSubAgent,
  seedTask,
  taskItem,
} from './__fixtures__/plan.js';
import { callAs, expectGateRefused, seedDevSetting } from './__fixtures__/plan-gate.js';
import { readRuns, REPO_PATH, seedRun } from './__fixtures__/repo-checks.js';

const U = fixture('HA');
const OTHER_USER = fixture('HB');
const AGENT = fixture('HC');
const LOCAL_KEY = `local:${AGENT}:~/work/app`;
const KEPT_RUNS = 20;
const REQUEST_SQL = 'SELECT runtime.plan_gate_request($1, $2::jsonb, $3) AS r';

interface Plan {
  task: string;
  id: string;
}

/** A plan of AGENT on branch `feature/x` unless `extra` says otherwise, and its lead task. */
async function plan(c: pg.Client, extra: PlanArgs = {}, taint: string[] = []): Promise<Plan> {
  const task = await seedTask(c, U, AGENT, taint);
  const args = createArgs({ tasks: [taskItem('t1')], branch: 'feature/x', ...extra });
  const res = await callPlan(c, U, 'create', task, args);
  return { task, id: res.plan.id };
}

const request = (c: pg.Client, p: Plan, args: PlanArgs = {}, tainted = false) =>
  callAs<{ mode: string; run_id: string }>(c, PLAN_ROLE, U, REQUEST_SQL, [
    p.task,
    JSON.stringify({ plan: p.id, repo_path: REPO_PATH, ...args }),
    tainted,
  ]);

const refuse = (c: pg.Client, task: string, args: PlanArgs, code: string, user = U) =>
  expectGateRefused(
    c,
    { role: PLAN_ROLE, user, sql: REQUEST_SQL, params: [task, JSON.stringify(args), false] },
    code,
  );

describe.skipIf(!dbUrl)('plan gate request (0199, integration)', () => {
  it('files a requested gate run with has_pr_tool and the caller', () =>
    planTx(async (c) => {
      const p = await plan(c, {}, ['web']);
      const res = await request(c, p, { has_pr_tool: true });
      expect(res.mode).toBe('runtime');
      expect(await readRuns(c, U, p.id)).toMatchObject([
        {
          id: res.run_id,
          user_id: U,
          agent_id: AGENT,
          kind: 'gate',
          scope: null,
          wave: null,
          repo_path: REPO_PATH,
          state: 'requested',
          args: { has_pr_tool: true },
          requested_task_id: p.task,
          task_ids: [],
          tainted: true,
        },
      ]);
    }));

  it('stores has_pr_tool false unless it is exactly true', () =>
    planTx(async (c) => {
      const p = await plan(c);
      await request(c, p, { has_pr_tool: 'true' });
      expect((await readRuns(c, U, p.id))[0]).toMatchObject({ args: { has_pr_tool: false } });
    }));

  it('lets a local ungated plan without a branch ask for its gate on HEAD', () =>
    planTx(async (c) => {
      const p = await plan(c, { repo_key: LOCAL_KEY, branch: undefined });
      expect((await request(c, p)).mode).toBe('runtime');
    }));

  it('refuses plan_no_branch for a remote plan or a gated agent without a branch', () =>
    planTx(async (c) => {
      const remote = await plan(c, { branch: undefined });
      await refuse(c, remote.task, { plan: remote.id, repo_path: REPO_PATH }, 'plan_no_branch');
      await asOwner(c, U, "UPDATE runtime.plan SET status = 'abandoned' WHERE id = $1", [
        remote.id,
      ]);
      await seedDevSetting(c, U, AGENT);
      const local = await plan(c, { repo_key: LOCAL_KEY, branch: undefined });
      await refuse(c, local.task, { plan: local.id, repo_path: REPO_PATH }, 'plan_no_branch');
      expect(await readRuns(c, U, local.id)).toEqual([]);
    }));

  it('refuses a plan not open, a bad repo path, a live run and a sub-agent', () =>
    planTx(async (c) => {
      const p = await plan(c);
      const args = { plan: p.id, repo_path: REPO_PATH };
      for (const path of [undefined, '/abs/path', '~/a/../b', 'x']) {
        await refuse(c, p.task, { plan: p.id, repo_path: path }, 'plan_repo_path');
      }
      await request(c, p);
      await refuse(c, p.task, args, 'plan_run_active');
      const sub = await seedSubAgent(c, U, AGENT, { planId: p.id, planTaskId: 't1' });
      await refuse(c, sub, args, 'plan_lead_only');
      await asOwner(c, U, "UPDATE runtime.plan SET status = 'paused' WHERE id = $1", [p.id]);
      await refuse(c, p.task, args, 'plan_not_open');
      expect(await readRuns(c, U, p.id)).toHaveLength(1);
    }));

  it("refuses another user's plan and an unknown task", () =>
    planTx(async (c) => {
      const p = await plan(c);
      const args = { plan: p.id, repo_path: REPO_PATH };
      await refuse(c, p.task, args, 'plan_task_unknown', OTHER_USER);
      const other = await seedTask(c, OTHER_USER, AGENT);
      await refuse(c, other, args, 'plan_not_found', OTHER_USER);
      await refuse(c, randomUlid(), args, 'plan_task_unknown');
    }));

  it('keeps only the newest 20 finished runs, so gate runs can prune a passed verify', () =>
    planTx(async (c) => {
      // plan_run_new keeps a plan's newest 20 finished runs of any kind, so many gate runs can
      // prune a passed verify run and make the checks clause fail: accepted, it only is stricter.
      const p = await plan(c);
      const verify = randomUlid();
      const old = { created_at: '2020-01-01Z', scope: 'plan' };
      await seedRun(c, U, { id: verify, agentId: AGENT, planId: p.id }, old);
      for (let i = 0; i <= KEPT_RUNS; i += 1) {
        await request(c, p);
        const sql = "UPDATE runtime.verify_run SET state = 'failed' WHERE state = 'requested'";
        await asOwner(c, U, sql);
      }
      const runs = await readRuns(c, U, p.id);
      expect(runs.map((r) => r['id'])).not.toContain(verify);
      expect(runs.every((r) => r['kind'] === 'gate')).toBe(true);
    }));

  it('lets only agent_worker_plan execute it', () =>
    planTx(async (c) => {
      for (const role of ['runtime_service', 'platform_api_plans']) {
        await asRole(c, role, U);
        const params = [randomUlid(), '{}', false];
        await expectDenied(c, REQUEST_SQL, params, PG_INSUFFICIENT_PRIVILEGE);
      }
    }));
});
