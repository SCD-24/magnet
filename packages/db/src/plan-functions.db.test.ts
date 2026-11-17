import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  dbUrl,
  expectDenied,
  fixture,
  NO_TENANT,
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
  PLAN_ROLE,
  type PlanSummary,
  readPlan,
  readPlanTasks,
  seedSubAgent,
  seedTask,
  taskItem,
  planTx,
} from './__fixtures__/plan.js';

const FUNCTIONS_FILE = '0179_plan_functions.sql';
const U = fixture('FA');
const OTHER = fixture('FB');
const AGENT = fixture('FC');
const OTHER_AGENT = fixture('FD');
const MAX_TASKS = 40;
const WAVE_OVER_MAX = 9;
const SHA = 'a'.repeat(40);
const CALL_SQL = 'SELECT runtime.plan_create($1, $2::jsonb, false)';

interface Created {
  plan: PlanSummary;
  created: boolean;
}

/** The link rows of a plan as `task id -> role`. */
async function links(c: pg.Client, plan: string): Promise<Record<string, string>> {
  const rows = await asOwner<{ task_id: string; role: string }>(
    c,
    U,
    'SELECT task_id, role FROM runtime.plan_link WHERE plan_id = $1',
    [plan],
  );
  return Object.fromEntries(rows.map((row) => [row.task_id, row.role]));
}

/** Creates a plan from a fresh task of AGENT under U; returns the task and the result. */
async function create(
  c: pg.Client,
  extra: Record<string, unknown> = {},
  tainted = false,
  inheritedTaint: string[] = [],
): Promise<{ task: string; res: Created }> {
  const task = await seedTask(c, U, AGENT, inheritedTaint);
  const res = await callPlan<Created>(c, U, 'create', task, createArgs(extra), tainted);
  return { task, res };
}

/** The tainted flags of a plan and of its tasks. */
async function taints(c: pg.Client, plan: string): Promise<{ plan: unknown; tasks: unknown[] }> {
  const row = await readPlan(c, U, plan);
  const tasks = await readPlanTasks(c, U, plan);
  return { plan: row['tainted'], tasks: tasks.map((task) => task['tainted']) };
}

describe.skipIf(!dbUrl)('plan functions: the caller and create (0179, integration)', () => {
  it('creates a plan once per repo key and returns it unchanged the second time', async () => {
    await planTx(async (c) => {
      const { task, res } = await create(c, { base_ref: 'main', base_sha: SHA, branch: 'fix' });
      expect(res.created).toBe(true);
      expect(res.plan).toEqual({
        id: expect.stringMatching(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/) as string,
        status: 'open',
        status_reason: null,
        question: null,
        repo_key: 'git.example.org/team/app',
        repo_label: 'team/app',
        approval_required: false,
        approved: false,
        base_ref: 'main',
        base_sha: SHA,
        branch: 'fix',
        tainted: false,
        tasks: [
          { id: 't1', wave: 1, title: 'Task t1', status: 'open', attempts: 0 },
          { id: 't2', wave: 2, title: 'Task t2', status: 'open', attempts: 0 },
        ],
      });
      const later = await seedTask(c, U, AGENT);
      const again = await callPlan<Created>(
        c,
        U,
        'create',
        later,
        createArgs({ goal: 'Another goal.', tasks: [taskItem('t9')] }),
        true,
      );
      expect(again).toEqual({ plan: res.plan, created: false });
      const row = await readPlan(c, U, res.plan.id);
      expect(row).toMatchObject({
        user_id: U,
        agent_id: AGENT,
        request: 'Fix the parser.',
        goal: 'The parser accepts empty input.',
        out_of_scope: '',
        tainted: false,
      });
      expect(await links(c, res.plan.id)).toEqual({ [task]: 'lead', [later]: 'continuation' });
    });
  });

  it('opens a new plan for a repo key once the earlier one is shipped', async () => {
    await planTx(async (c) => {
      const { res } = await create(c);
      await asOwner(c, U, "UPDATE runtime.plan SET status = 'shipped' WHERE id = $1", [
        res.plan.id,
      ]);
      const next = await create(c);
      expect(next.res.created).toBe(true);
      expect(next.res.plan.id).not.toBe(res.plan.id);
    });
  });

  it('never lets another agent or another tenant reach a plan', async () => {
    await planTx(async (c) => {
      const { task, res } = await create(c);
      const args = { plan: res.plan.id, goal: 'Taken over.' };
      const otherAgentTask = await seedTask(c, U, OTHER_AGENT);
      const call = { fn: 'update' as const, taskId: otherAgentTask, args };
      await expectRefused(c, U, call, 'plan_not_found');
      const otherTenantTask = await seedTask(c, OTHER, AGENT);
      await expectRefused(c, OTHER, { ...call, taskId: otherTenantTask }, 'plan_not_found');
      await expectRefused(c, OTHER, { ...call, taskId: task }, 'plan_task_unknown');
      const own = await callPlan<Created>(c, U, 'create', otherAgentTask, createArgs());
      expect(own.created).toBe(true);
      expect(own.plan.id).not.toBe(res.plan.id);
      const foreign = await callPlan<Created>(c, OTHER, 'create', otherTenantTask, createArgs());
      expect(foreign.created).toBe(true);
      expect((await readPlan(c, U, res.plan.id))['goal']).toBe('The parser accepts empty input.');
      expect(await links(c, res.plan.id)).toEqual({ [task]: 'lead' });
    });
  });

  it('refuses a task it does not know, and a call without a tenant', async () => {
    await planTx(async (c) => {
      const { task, res } = await create(c);
      const unknown = randomUlid();
      const update = { plan: res.plan.id, goal: 'g' };
      await expectRefused(
        c,
        U,
        { fn: 'create', taskId: unknown, args: createArgs() },
        'plan_task_unknown',
      );
      await expectRefused(
        c,
        U,
        { fn: 'update', taskId: unknown, args: update },
        'plan_task_unknown',
      );
      await expectRefused(
        c,
        NO_TENANT,
        { fn: 'update', taskId: task, args: update },
        'plan_task_unknown',
      );
    });
  });

  it('refuses create and update from a sub-agent task', async () => {
    await planTx(async (c) => {
      const { res } = await create(c);
      const sub = await seedSubAgent(c, U, AGENT, { planId: res.plan.id, planTaskId: 't1' });
      const args = createArgs({ repo_key: 'git.example.org/team/other' });
      await expectRefused(c, U, { fn: 'create', taskId: sub, args }, 'plan_lead_only');
      const update = { plan: res.plan.id, goal: 'Changed by a sub-agent.' };
      await expectRefused(c, U, { fn: 'update', taskId: sub, args: update }, 'plan_lead_only');
      const unlinked = await seedSubAgent(c, U, AGENT);
      await expectRefused(c, U, { fn: 'update', taskId: unlinked, args: update }, 'plan_lead_only');
    });
  });

  it('links a later task of the agent as a continuation on its first update', async () => {
    await planTx(async (c) => {
      const { task, res } = await create(c);
      const later = await seedTask(c, U, AGENT);
      const args = { plan: res.plan.id, goal: 'Continued.' };
      await callPlan(c, U, 'update', later, args);
      await callPlan(c, U, 'update', later, args);
      await callPlan(c, U, 'update', task, args);
      expect(await links(c, res.plan.id)).toEqual({ [task]: 'lead', [later]: 'continuation' });
    });
  });

  it('caps a plan at 40 tasks and refuses a task of a bad shape', async () => {
    await planTx(async (c) => {
      const task = await seedTask(c, U, AGENT);
      const many = Array.from({ length: MAX_TASKS + 1 }, (_, i) => taskItem(`t${i}`));
      const refuse = (tasks: unknown, code: string): Promise<void> =>
        expectRefused(c, U, { fn: 'create', taskId: task, args: createArgs({ tasks }) }, code);
      await refuse(many, 'plan_cap');
      // JSON drops an undefined value, so these two lack the key.
      const untitled = taskItem('t1', { title: undefined });
      const keyless = createArgs({ repo_key: undefined });
      const invalid: unknown[] = [
        [taskItem('t1', { wave: WAVE_OVER_MAX })],
        [taskItem('t1', { wave: 0 })],
        [taskItem('t1', { wave: '1' })],
        [taskItem('t1'), taskItem('t1')],
        [taskItem('Bad_Id')],
        [taskItem('t1', { title: '' })],
        [taskItem('t1', { files: [''] })],
        [taskItem('t1', { complexity: 'huge' })],
        [taskItem('t1', { status: 'done' })],
        [untitled],
        ['t1'],
        { id: 't1' },
      ];
      for (const tasks of invalid) await refuse(tasks, 'plan_invalid');
      await expectRefused(c, U, { fn: 'create', taskId: task, args: keyless }, 'plan_invalid');
      const badRisk = createArgs({ risk: { deletes_data: 'yes' } });
      await expectRefused(c, U, { fn: 'create', taskId: task, args: badRisk }, 'plan_invalid');
      const res = await callPlan<Created>(
        c,
        U,
        'create',
        task,
        createArgs({ tasks: many.slice(0, MAX_TASKS) }),
      );
      expect(res.plan.tasks).toHaveLength(MAX_TASKS);
    });
  });

  it('needs approval when a create carries a risk flag', async () => {
    await planTx(async (c) => {
      const risky = await create(c, { risk: { deletes_data: true, changes_stored_format: false } });
      expect(risky.res.plan).toMatchObject({ approval_required: true, approved: false });
      expect(await readPlan(c, U, risky.res.plan.id)).toMatchObject({
        risk: { deletes_data: true, changes_stored_format: false },
        approval_required: true,
        approved_at: null,
      });
      const safe = await create(c, {
        repo_key: 'git.example.org/team/safe',
        risk: { deletes_data: false },
      });
      expect(safe.res.plan.approval_required).toBe(false);
    });
  });

  it('derives taint from p_tainted or from the taint the task inherited', async () => {
    await planTx(async (c) => {
      const flagged = await create(c, { repo_key: 'r/flagged' }, true);
      expect(await taints(c, flagged.res.plan.id)).toEqual({ plan: true, tasks: [true, true] });
      const clean = await create(c, { repo_key: 'r/clean' }, false);
      expect(await taints(c, clean.res.plan.id)).toEqual({ plan: false, tasks: [false, false] });
      const inherited = await create(c, { repo_key: 'r/inherited' }, false, ['web']);
      expect(await taints(c, inherited.res.plan.id)).toEqual({ plan: true, tasks: [true, true] });
    });
  });

  it('closes the helpers to the worker and the functions to every other role', async () => {
    await planTx(async (c) => {
      const { task, res } = await create(c);
      await asRole(c, PLAN_ROLE, U);
      const helperCalls: [string, unknown[]][] = [
        ['SELECT runtime.plan_new_id()', []],
        ['SELECT runtime.plan_actor($1, false)', [task]],
        ['SELECT runtime.plan_summary($1)', [res.plan.id]],
        ['SELECT runtime.plan_put_tasks($1, $2, $3::jsonb, false)', [res.plan.id, U, '[]']],
        ['SELECT runtime.plan_task_valid($1::jsonb, true)', ['{}']],
        ["SELECT runtime.plan_fields_ok($1::jsonb, '{}')", ['{}']],
      ];
      for (const [sql, params] of helperCalls) {
        await expectDenied(c, sql, params, PG_INSUFFICIENT_PRIVILEGE);
      }
      const open = await c.query(
        `SELECT p.oid::regprocedure::text AS fn FROM pg_proc p
          WHERE p.pronamespace = 'runtime'::regnamespace AND p.proname LIKE 'plan\\_%'
            AND NOT p.prosecdef AND has_function_privilege($1, p.oid, 'EXECUTE')`,
        [PLAN_ROLE],
      );
      expect(open.rows).toEqual([]);
      const args = [task, JSON.stringify(createArgs())];
      for (const role of ['runtime_service', 'agent_worker_skills']) {
        await asRole(c, role, U);
        await expectDenied(c, CALL_SQL, args, PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });

  it('re-applies cleanly on top of an already migrated database', async () => {
    await planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, FUNCTIONS_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });
});
