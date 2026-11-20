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
import {
  asOwner,
  asRole,
  callPlan,
  createArgs,
  expectRefused,
  PLAN_REFUSAL_STATE,
  PLAN_ROLE,
  type PlanArgs,
  seedSubAgent,
  seedTask,
  seedWorkspaceSubAgent,
  setTaskStatus,
  taskItem,
  planTx,
  type WorkspaceRow,
} from './__fixtures__/plan.js';

const MIGRATION_FILE = '0191_plan_parallel_rules.sql';
const U = fixture('QA');
const AGENT = fixture('QB');
const OTHER_AGENT = fixture('QC');
const SHA = 'a'.repeat(40);
const PASS = { command: 'pnpm test', exit_code: 0 };
const UNMERGED = 'plan_branch_unmerged';
const LEFT_CAP = 40;
const LEFT_SQL = 'SELECT runtime.plan_left($1, $2::jsonb) AS r';
/** Creation times of seeded rows: inside one transaction now() does not move. */
const EARLY = '2020-01-01T00:00:00Z';
const LATE = '2020-01-02T00:00:00Z';
const FUTURE = '2999-01-01T00:00:00Z';

interface Plan {
  task: string;
  id: string;
}

interface Left {
  task: string;
  branch: string;
  path: string;
  state: string;
}

/** Creates a plan of AGENT with tasks t1 and t2 in wave 1 and starts t1. */
async function start(c: pg.Client): Promise<Plan> {
  const task = await seedTask(c, U, AGENT);
  const args = createArgs({ tasks: [taskItem('t1'), taskItem('t2')] });
  const res = await callPlan(c, U, 'create', task, args);
  await callPlan(c, U, 'task_set', task, { plan: res.plan.id, op: 'start', ids: ['t1'] });
  return { task, id: res.plan.id };
}

/** Seeds a sub-agent row of t1 with a worktree unless `row` says otherwise. */
function seedRow(c: pg.Client, plan: Plan, row: Partial<WorkspaceRow> = {}): Promise<string> {
  const full = { planId: plan.id, planTaskId: 't1', state: 'kept', createdAt: EARLY, ...row };
  return seedWorkspaceSubAgent(c, U, AGENT, full);
}

/** The verify of wave 1 by the lead. */
function verifyCall(plan: Plan): { fn: 'record_checks'; taskId: string; args: PlanArgs } {
  const args = { plan: plan.id, scope: 'wave', wave: 1, commit: SHA, checks: [PASS] };
  return { fn: 'record_checks', taskId: plan.task, args };
}

/** Expects the verify of wave 1 to pass, then starts t1 again for the next case. */
async function passes(c: pg.Client, plan: Plan): Promise<void> {
  const call = verifyCall(plan);
  const res = await callPlan<{ passed: boolean; done: string[] }>(
    c,
    U,
    call.fn,
    call.taskId,
    call.args,
  );
  expect(res).toMatchObject({ passed: true, done: ['t1'] });
  await setTaskStatus(c, U, plan.id, 't1', 'started');
}

/** Sets the workspace state of a seeded row as the table owner. */
async function setState(c: pg.Client, id: string, state: string): Promise<void> {
  await asOwner(c, U, 'UPDATE runtime.sub_agent SET workspace_state = $2 WHERE id = $1', [
    id,
    state,
  ]);
}

/** Calls `runtime.plan_left` as the agent worker from `task`. */
async function left(c: pg.Client, task: string, args: PlanArgs): Promise<{ left: Left[] }> {
  await asRole(c, PLAN_ROLE, U);
  const res = await c.query<{ r: { left: Left[] } }>(LEFT_SQL, [task, JSON.stringify(args)]);
  return res.rows[0]!.r;
}

/** Expects `runtime.plan_left` from `task` to be refused with `code`. */
async function leftRefused(c: pg.Client, task: string, args: PlanArgs, code: string) {
  await c.query('SAVEPOINT left_refused');
  await expect(left(c, task, args)).rejects.toMatchObject({
    code: PLAN_REFUSAL_STATE,
    message: code,
  });
  await c.query('ROLLBACK TO left_refused');
}

describe.skipIf(!dbUrl)(
  'plan rules for parallel work: unmerged branches (0191, integration)',
  () => {
    it('refuses a verify while the newest worktree of a started task is not merged', async () => {
      await planTx(async (c) => {
        const plan = await start(c);
        const id = await seedRow(c, plan);
        for (const state of ['kept', 'conflict', 'uncommitted', 'ready', 'pending']) {
          await setState(c, id, state);
          await expectRefused(c, U, verifyCall(plan), UNMERGED);
        }
        const checks = 'SELECT count(*)::int AS n FROM runtime.plan_check WHERE plan_id = $1';
        expect(await asOwner(c, U, checks, [plan.id])).toEqual([{ n: 0 }]);
        for (const state of ['merged', 'removed', 'failed']) {
          await setState(c, id, state);
          await passes(c, plan);
        }
      });
    });

    it('passes for no sub-agent, a folder workspace, a reviewer and another task', async () => {
      await planTx(async (c) => {
        const plan = await start(c);
        await passes(c, plan);
        await seedRow(c, plan, { repo: null });
        await seedRow(c, plan, { reviewId: randomUlid() });
        await seedRow(c, plan, { planTaskId: 't2' });
        await passes(c, plan);
      });
    });

    it('decides by the newest task row; a helper row neither blocks nor hides', async () => {
      await planTx(async (c) => {
        const plan = await start(c);
        const older = await seedRow(c, plan, { createdAt: EARLY });
        const newer = await seedRow(c, plan, { state: 'merged', createdAt: LATE });
        await passes(c, plan);
        const helper = await seedRow(c, plan, { parentId: newer, createdAt: FUTURE });
        await passes(c, plan);
        await setState(c, newer, 'kept');
        await setState(c, helper, 'merged');
        await expectRefused(c, U, verifyCall(plan), UNMERGED);
        await setState(c, newer, 'merged');
        await seedRow(c, plan, { parentId: older, createdAt: FUTURE });
        await passes(c, plan);
      });
    });

    it('passes once the lead blocked the task after the sub-agent was created', async () => {
      await planTx(async (c) => {
        const plan = await start(c);
        const set = (op: string): Promise<unknown> =>
          callPlan(c, U, 'task_set', plan.task, {
            plan: plan.id,
            op,
            ids: ['t1'],
            reason: 'Mine.',
          });
        const id = await seedRow(c, plan, { createdAt: FUTURE });
        await set('block');
        await set('start');
        await expectRefused(c, U, verifyCall(plan), UNMERGED);
        await asOwner(c, U, 'UPDATE runtime.sub_agent SET created_at = $2 WHERE id = $1', [
          id,
          EARLY,
        ]);
        await passes(c, plan);
      });
    });

    it('lists the worktrees that are left, oldest first, with the names of a failed one', async () => {
      await planTx(async (c) => {
        const plan = await start(c);
        const states = ['ready', 'kept', 'conflict', 'uncommitted', 'failed', 'failed', 'merged'];
        const ids: string[] = [];
        for (const [i, state] of [...states, 'removed', 'pending'].entries()) {
          const createdAt = new Date(Date.UTC(2020, 0, 1 + i)).toISOString();
          ids.push(await seedRow(c, plan, { state, createdAt, repo: i === 5 ? null : '~/app' }));
        }
        const names = `UPDATE runtime.sub_agent SET workspace_branch = NULL, workspace_path = NULL
        WHERE id = $1`;
        await asOwner(c, U, names, [ids[4]]);
        const res = await left(c, plan.task, { plan: plan.id });
        const named = (i: number): Left => ({
          task: 't1',
          branch: `sub/${ids[i]!.toLowerCase()}`,
          path: `~/.sub-agents/${ids[i]!.toLowerCase()}`,
          state: states[i]!,
        });
        expect(res).toEqual({ left: [0, 1, 2, 3, 4].map(named) });
      });
    });

    it('caps the list at 40 and works on an abandoned plan', async () => {
      await planTx(async (c) => {
        const plan = await start(c);
        for (let i = 0; i <= LEFT_CAP; i += 1) {
          const createdAt = new Date(Date.UTC(2020, 0, 1, 0, i)).toISOString();
          await seedRow(c, plan, { planTaskId: i === LEFT_CAP ? 't2' : 't1', createdAt });
        }
        await asOwner(c, U, "UPDATE runtime.plan SET status = 'abandoned' WHERE id = $1", [
          plan.id,
        ]);
        const res = await left(c, plan.task, { plan: plan.id });
        expect(res.left).toHaveLength(LEFT_CAP);
        expect(res.left.every((row) => row.task === 't1')).toBe(true);
      });
    });

    it('is for the lead of the plan only', async () => {
      await planTx(async (c) => {
        const plan = await start(c);
        const args = { plan: plan.id };
        const sub = await seedSubAgent(c, U, AGENT, { planId: plan.id, planTaskId: 't1' });
        await leftRefused(c, sub, args, 'plan_lead_only');
        const reviewer = await seedSubAgent(c, U, AGENT, {
          planId: plan.id,
          reviewId: randomUlid(),
        });
        await leftRefused(c, reviewer, args, 'plan_lead_only');
        const other = await seedTask(c, U, OTHER_AGENT);
        await leftRefused(c, other, args, 'plan_not_found');
        await leftRefused(c, plan.task, { plan: randomUlid() }, 'plan_not_found');
        await leftRefused(c, plan.task, { plan: 'x' }, 'plan_invalid');
        expect(await left(c, plan.task, args)).toEqual({ left: [] });
      });
    });

    it('gives runtime_service the path check and not the list', async () => {
      await planTx(async (c) => {
        const plan = await start(c);
        await asRole(c, 'runtime_service', U);
        const sql = 'SELECT runtime.plan_paths_overlap($1::jsonb, $2::jsonb) AS r';
        const res = await c.query<{ r: boolean }>(sql, ['["src/"]', '["src//a.ts"]']);
        expect(res.rows[0]!.r).toBe(true);
        await expectDenied(
          c,
          LEFT_SQL,
          [plan.task, JSON.stringify({ plan: plan.id })],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      });
    });

    it('re-applies twice in one transaction', async () => {
      await planTx(async (c) => {
        const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
        await reapplyMigrationSql(c, sql);
        await reapplyMigrationSql(c, sql);
      });
    });
  },
);
