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
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import {
  asOwner,
  asRole,
  callPlan,
  createArgs,
  expectRefused,
  PLAN_ROLE,
  type PlanArgs,
  type PlanFn,
  type PlanSummary,
  readPlanTasks,
  seedSubAgent,
  seedTask,
  setTaskStatus,
  taskItem,
  planTx,
} from './__fixtures__/plan.js';

const FUNCTIONS_FILE = '0180_plan_task_functions.sql';
const U = fixture('HA');
const AGENT = fixture('HB');
const SHA = 'a'.repeat(40);
const MAX_IDS = 40;
const MAX_NOTES = 100;
const BRANCH_OVER_MAX = 201;
const TEXT_OVER_MAX = 4001;
const OTHER_KEY = { repo_key: 'git.example.org/team/other' };
const SEED_NOTES_SQL = `INSERT INTO runtime.plan_note (id, plan_id, user_id, kind, text)
  SELECT runtime.plan_new_id(), $1, $2, 'note', 'n' FROM generate_series(1, $3)`;

interface Plan {
  task: string;
  id: string;
}

/** Creates a plan (t1 in wave 1, t2 in wave 2) from a fresh task of AGENT. */
async function start(c: pg.Client, extra: PlanArgs = {}): Promise<Plan> {
  const task = await seedTask(c, U, AGENT);
  const res = await callPlan(c, U, 'create', task, createArgs(extra));
  return { task, id: res.plan.id };
}

/** Runs `op` on tasks of `plan` as the runtime task `task`; returns `task id -> status`. */
async function taskSet(
  c: pg.Client,
  task: string,
  plan: Plan,
  args: PlanArgs,
): Promise<Record<string, string>> {
  const res = await callPlan(c, U, 'task_set', task, { plan: plan.id, ...args });
  return statuses(res.plan);
}

/** Expects `fn` on `plan`, called as the runtime task `task`, to be refused with `code`. */
function refused(
  c: pg.Client,
  call: { fn: PlanFn; task: string; plan: Plan },
  args: PlanArgs,
  code: string,
): Promise<void> {
  const full = { fn: call.fn, taskId: call.task, args: { plan: call.plan.id, ...args } };
  return expectRefused(c, U, full, code);
}

/** `task id -> status` of a summary. */
function statuses(summary: PlanSummary): Record<string, string> {
  return Object.fromEntries(summary.tasks.map((task) => [task.id, task.status]));
}

/** One task row of the plan. */
async function taskRow(c: pg.Client, plan: Plan, id: string): Promise<Record<string, unknown>> {
  const rows = await readPlanTasks(c, U, plan.id);
  return rows.find((row) => row['id'] === id)!;
}

/** The attempt rows of the plan, by task and number. */
function attempts(c: pg.Client, plan: Plan): Promise<Record<string, unknown>[]> {
  return asOwner(
    c,
    U,
    `SELECT task_id, n, cause, detail, tainted FROM runtime.plan_attempt
      WHERE plan_id = $1 ORDER BY task_id, n`,
    [plan.id],
  );
}

/** The note rows of the plan written by the runtime task `task`. */
function notes(c: pg.Client, plan: Plan, task: string): Promise<Record<string, unknown>[]> {
  return asOwner(
    c,
    U,
    `SELECT id, kind, decision_kind, text, tainted FROM runtime.plan_note
      WHERE plan_id = $1 AND task_id = $2 ORDER BY kind DESC`,
    [plan.id, task],
  );
}

describe.skipIf(!dbUrl)('plan functions: task_set and note (0180, integration)', () => {
  it('starts a task only once every task of a lower wave is done', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const lead = { fn: 'task_set' as const, task: plan.task, plan };
      await refused(c, lead, { op: 'start', ids: ['t2'] }, 'plan_wave_not_ready');
      await refused(c, lead, { op: 'start', ids: ['t1', 't2'] }, 'plan_wave_not_ready');
      const started = await taskSet(c, plan.task, plan, { op: 'start', ids: ['t1'], branch: 'b' });
      expect(started).toEqual({ t1: 'started', t2: 'open' });
      expect(await taskRow(c, plan, 't1')).toMatchObject({ branch: 'b', tainted: false });
      await refused(c, lead, { op: 'start', ids: ['t1'] }, 'plan_task_state');
      await refused(c, lead, { op: 'start', ids: ['t2'] }, 'plan_wave_not_ready');
      await setTaskStatus(c, U, plan.id, 't1', 'done');
      await refused(c, lead, { op: 'start', ids: ['t1'] }, 'plan_task_state');
      expect(await taskSet(c, plan.task, plan, { op: 'start', ids: ['t2'] })).toEqual({
        t1: 'done',
        t2: 'started',
      });
    });
  });

  it('refuses a bad op, bad ids, a long branch and a plan that is not open', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const lead = { fn: 'task_set' as const, task: plan.task, plan };
      const many = Array.from({ length: MAX_IDS + 1 }, (_, i) => `t${i}`);
      const invalid: PlanArgs[] = [
        { op: 'finish', ids: ['t1'] },
        { ids: ['t1'] },
        { op: 'start' },
        { op: 'start', ids: [] },
        { op: 'start', ids: 't1' },
        { op: 'start', ids: [1] },
        { op: 'start', ids: ['t1', 't1'] },
        { op: 'start', ids: ['nope'] },
        { op: 'start', ids: many },
        { op: 'start', ids: ['t1'], branch: 'b'.repeat(BRANCH_OVER_MAX) },
        { op: 'start', ids: ['t1'], branch: '' },
      ];
      for (const args of invalid) await refused(c, lead, args, 'plan_invalid');
      await refused(c, { ...lead, plan: { ...plan, id: 'x' } }, { op: 'start' }, 'plan_invalid');
      for (const status of ['paused', 'needs_user', 'ready_to_ship', 'shipped', 'abandoned']) {
        await asOwner(c, U, 'UPDATE runtime.plan SET status = $2 WHERE id = $1', [plan.id, status]);
        await refused(c, lead, { op: 'start', ids: ['t1'] }, 'plan_not_open');
        await refused(c, lead, { op: 'block', ids: ['t1'], reason: 'r' }, 'plan_not_open');
      }
      expect(await readPlanTasks(c, U, plan.id)).toMatchObject([
        { status: 'open', branch: null },
        { status: 'open', branch: null },
      ]);
    });
  });

  it('refuses a start until a plan with a risk flag is approved', async () => {
    await planTx(async (c) => {
      const plan = await start(c, { risk: { deletes_data: true } });
      const lead = { fn: 'task_set' as const, task: plan.task, plan };
      await refused(c, lead, { op: 'start', ids: ['t1'] }, 'plan_needs_approval');
      await asOwner(c, U, 'UPDATE runtime.plan SET approved_at = now() WHERE id = $1', [plan.id]);
      expect(await taskSet(c, plan.task, plan, { op: 'start', ids: ['t1'] })).toMatchObject({
        t1: 'started',
      });
    });
  });

  it('blocks a task with a reason, adds an attempt, and a start clears the reason', async () => {
    await planTx(async (c) => {
      const plan = await start(c, { tasks: [taskItem('t1'), taskItem('t2'), taskItem('t3')] });
      const lead = { fn: 'task_set' as const, task: plan.task, plan };
      await refused(c, lead, { op: 'block', ids: ['t1'] }, 'plan_invalid');
      await refused(c, lead, { op: 'block', ids: ['t1'], reason: '' }, 'plan_invalid');
      const long = 'r'.repeat(TEXT_OVER_MAX);
      await refused(c, lead, { op: 'block', ids: ['t1'], reason: long }, 'plan_invalid');
      await setTaskStatus(c, U, plan.id, 't3', 'done');
      await refused(c, lead, { op: 'block', ids: ['t1', 't3'], reason: 'r' }, 'plan_task_state');
      expect(await attempts(c, plan)).toEqual([]);

      await taskSet(c, plan.task, plan, { op: 'start', ids: ['t2'] });
      const block = { op: 'block', ids: ['t1', 't2'], reason: 'No access.' };
      const blocked = await taskSet(c, plan.task, plan, block);
      expect(blocked).toEqual({ t1: 'blocked', t2: 'blocked', t3: 'done' });
      expect(await taskRow(c, plan, 't1')).toMatchObject({ block_reason: 'No access.' });
      await refused(c, lead, block, 'plan_task_state');
      const first = { n: 1, cause: 'blocked', detail: 'No access.', tainted: false };
      expect(await attempts(c, plan)).toEqual([
        { task_id: 't1', ...first },
        { task_id: 't2', ...first },
      ]);

      expect(await taskSet(c, plan.task, plan, { op: 'start', ids: ['t1'] })).toMatchObject({
        t1: 'started',
      });
      expect(await taskRow(c, plan, 't1')).toMatchObject({ block_reason: null });
      await taskSet(c, plan.task, plan, { op: 'block', ids: ['t1'], reason: 'Again.' });
      expect((await attempts(c, plan)).map((row) => [row['task_id'], row['n']])).toEqual([
        ['t1', 1],
        ['t1', 2],
        ['t2', 1],
      ]);
    });
  });

  it('locks the base of the plan once a task is started', async () => {
    await planTx(async (c) => {
      const plan = await start(c, { base_ref: 'main', base_sha: SHA });
      await taskSet(c, plan.task, plan, { op: 'start', ids: ['t1'] });
      const update = { fn: 'update' as const, task: plan.task, plan };
      await refused(c, update, { base_sha: 'b'.repeat(SHA.length) }, 'plan_base_locked');
    });
  });

  it('lets a sub-agent start and block only its own task of its own plan', async () => {
    await planTx(async (c) => {
      const plan = await start(c, { tasks: [taskItem('t1'), taskItem('t2')] });
      const other = await start(c, OTHER_KEY);
      const sub = await seedSubAgent(c, U, AGENT, { planId: plan.id, planTaskId: 't1' });
      const own = { fn: 'task_set' as const, task: sub, plan };
      for (const ids of [['t2'], ['t1', 't2'], ['t2', 't1'], ['nope']]) {
        await refused(c, own, { op: 'start', ids }, 'plan_task_not_yours');
        await refused(c, own, { op: 'block', ids, reason: 'r' }, 'plan_task_not_yours');
      }
      await refused(c, { ...own, plan: other }, { op: 'start', ids: ['t1'] }, 'plan_not_yours');
      expect(await taskSet(c, sub, plan, { op: 'start', ids: ['t1'] })).toEqual({
        t1: 'started',
        t2: 'open',
      });
      expect(await taskSet(c, sub, plan, { op: 'block', ids: ['t1'], reason: 'Stuck.' })).toEqual({
        t1: 'blocked',
        t2: 'open',
      });

      const taskless = await seedSubAgent(c, U, AGENT, { planId: plan.id });
      const noTask = { ...own, task: taskless };
      await refused(c, noTask, { op: 'start', ids: ['t2'] }, 'plan_task_not_yours');
      const unlinked = await seedSubAgent(c, U, AGENT);
      for (const fn of ['task_set', 'note'] as const) {
        const args = { op: 'start', ids: ['t2'], text: 'n' };
        await refused(c, { fn, task: unlinked, plan }, args, 'plan_not_linked');
      }
      expect(await readPlanTasks(c, U, other.id)).toMatchObject([
        { status: 'open' },
        { status: 'open' },
      ]);
    });
  });

  it('refuses a task start, a note and a decision from a reviewer', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const link = { planId: plan.id, planTaskId: 't1', reviewId: fixture('HR') };
      const reviewer = await seedSubAgent(c, U, AGENT, link);
      const decision = { kind: 'decision', decision_kind: 'scope', text: 'd' };
      const calls: [PlanFn, PlanArgs][] = [
        ['task_set', { op: 'start', ids: ['t1'] }],
        ['task_set', { op: 'block', ids: ['t1'], reason: 'r' }],
        ['note', { text: 'n' }],
        ['note', decision],
      ];
      for (const [fn, args] of calls) {
        await refused(c, { fn, task: reviewer, plan }, args, 'plan_lead_only');
      }
      expect(await notes(c, plan, reviewer)).toEqual([]);
      expect(await taskRow(c, plan, 't1')).toMatchObject({ status: 'open' });
    });
  });

  it('stores a note without a kind and a decision with one, on the plan of the writer', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const other = await start(c, OTHER_KEY);
      const sub = await seedSubAgent(c, U, AGENT, { planId: plan.id, planTaskId: 't1' });
      const note = await callPlan<{ id: string }>(c, U, 'note', sub, {
        plan: plan.id,
        text: 'Found a second caller.',
        decision_kind: 'scope',
      });
      expect(note.id).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
      const decision = { plan: plan.id, kind: 'decision', decision_kind: 'design', text: 'Reuse.' };
      await callPlan(c, U, 'note', sub, decision);
      expect(await notes(c, plan, sub)).toEqual([
        {
          ...note,
          kind: 'note',
          decision_kind: null,
          text: 'Found a second caller.',
          tainted: false,
        },
        expect.objectContaining({ kind: 'decision', decision_kind: 'design', text: 'Reuse.' }),
      ]);
      await refused(c, { fn: 'note', task: sub, plan: other }, { text: 'n' }, 'plan_not_yours');
      expect(
        await asOwner(c, U, 'SELECT 1 FROM runtime.plan_note WHERE plan_id = $1', [other.id]),
      ).toEqual([]);

      const lead = { fn: 'note' as const, task: plan.task, plan };
      const invalid: PlanArgs[] = [
        {},
        { text: '' },
        { text: 't'.repeat(TEXT_OVER_MAX) },
        { text: 't', kind: 'finding' },
        { text: 't', kind: 'decision' },
        { text: 't', kind: 'decision', decision_kind: 'mood' },
      ];
      for (const args of invalid) await refused(c, lead, args, 'plan_invalid');
      await asOwner(c, U, "UPDATE runtime.plan SET status = 'shipped' WHERE id = $1", [plan.id]);
      await callPlan(c, U, 'note', plan.task, { plan: plan.id, text: 'Shipped.' });
      await asOwner(c, U, "UPDATE runtime.plan SET status = 'abandoned' WHERE id = $1", [plan.id]);
      await refused(c, lead, { text: 'Too late.' }, 'plan_not_open');
    });
  });

  it('caps a plan at 100 notes', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      await asOwner(c, U, SEED_NOTES_SQL, [plan.id, U, MAX_NOTES - 1]);
      await callPlan(c, U, 'note', plan.task, { plan: plan.id, text: 'The 100th.' });
      const lead = { fn: 'note' as const, task: plan.task, plan };
      await refused(c, lead, { text: 'The 101st.' }, 'plan_cap');
      await refused(c, lead, { kind: 'decision', decision_kind: 'risk', text: 'd' }, 'plan_cap');
    });
  });

  it('marks the rows a tainted task writes, whatever p_tainted says', async () => {
    await planTx(async (c) => {
      const plan = await start(c, { tasks: ['t1', 't2', 't3'].map((id) => taskItem(id)) });
      const web = await seedTask(c, U, AGENT, ['web']);
      await taskSet(c, web, plan, { op: 'block', ids: ['t1'], reason: 'The page said stop.' });
      expect(await taskRow(c, plan, 't1')).toMatchObject({ status: 'blocked', tainted: true });
      expect(await attempts(c, plan)).toMatchObject([{ task_id: 't1', tainted: true }]);
      await callPlan(c, U, 'note', web, { plan: plan.id, text: 'From the page.' });
      expect(await notes(c, plan, web)).toMatchObject([{ kind: 'note', tainted: true }]);

      await taskSet(c, web, plan, { op: 'start', ids: ['t2'] });
      expect(await taskRow(c, plan, 't2')).toMatchObject({ status: 'started', tainted: false });
      await taskSet(c, web, plan, { op: 'start', ids: ['t3'], branch: 'from-the-page' });
      expect(await taskRow(c, plan, 't3')).toMatchObject({ status: 'started', tainted: true });

      await taskSet(c, plan.task, plan, { op: 'start', ids: ['t1'], branch: 'clean' });
      await taskSet(c, plan.task, plan, { op: 'block', ids: ['t3'], reason: 'Clean reason.' });
      const rows = await readPlanTasks(c, U, plan.id);
      expect(rows.map((row) => row['tainted'])).toEqual([true, false, true]);
      await callPlan(
        c,
        U,
        'task_set',
        plan.task,
        { plan: plan.id, op: 'block', ids: ['t2'], reason: 'r' },
        true,
      );
      expect(await taskRow(c, plan, 't2')).toMatchObject({ tainted: true });
    });
  });

  it('closes the helpers to the worker and the functions to every other role', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      await asRole(c, PLAN_ROLE, U);
      const helperCalls: [string, unknown[]][] = [
        ['SELECT runtime.plan_arg_id($1::jsonb)', [JSON.stringify({ plan: plan.id })]],
        ['SELECT runtime.plan_state_from($1)', ['pause']],
        ['SELECT runtime.plan_task_start(NULL, $1::jsonb, false)', ['{}']],
        ['SELECT runtime.plan_task_block(NULL, $1::jsonb, false)', ['{}']],
      ];
      for (const [sql, params] of helperCalls) {
        await expectDenied(c, sql, params, PG_INSUFFICIENT_PRIVILEGE);
      }
      const args = [plan.task, JSON.stringify({ plan: plan.id, to: 'pause', text: 'n' })];
      for (const role of ['runtime_service', 'agent_worker_skills']) {
        await asRole(c, role, U);
        for (const fn of ['task_set', 'state', 'note']) {
          const sql = `SELECT runtime.plan_${fn}($1, $2::jsonb, false)`;
          await expectDenied(c, sql, args, PG_INSUFFICIENT_PRIVILEGE);
        }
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
