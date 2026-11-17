import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { dbUrl, fixture, randomUlid } from './__fixtures__/db.js';
import {
  asOwner,
  callPlan,
  createArgs,
  expectRefused,
  type PlanArgs,
  type PlanSummary,
  readPlan,
  readPlanTasks,
  seedTask,
  setTaskStatus,
  taskItem,
  planTx,
} from './__fixtures__/plan.js';

const U = fixture('GA');
const AGENT = fixture('GB');
const SHA = 'a'.repeat(40);
const NEW_SHA = 'b'.repeat(40);
const LOCAL_KEY = `local:${AGENT}:~/work/app`;
const REMOTE = { remote: 'https://git.example.org/team/app.git', repo_label: 'team/app' };
const REMOTE_KEY = 'git.example.org/team/app';
const ATTEMPT_SQL = `INSERT INTO runtime.plan_attempt (plan_id, task_id, n, user_id, cause)
  VALUES ($1, 't1', 1, $2, 'blocked')`;

interface Plan {
  task: string;
  id: string;
}

/** Creates a plan from a fresh task of AGENT; `inheritedTaint` taints that task. */
async function start(
  c: pg.Client,
  extra: PlanArgs = {},
  inheritedTaint: string[] = [],
): Promise<Plan> {
  const task = await seedTask(c, U, AGENT, inheritedTaint);
  const res = await callPlan(c, U, 'create', task, createArgs(extra));
  return { task, id: res.plan.id };
}

/** Updates `plan` from its creating task and returns the summary. */
async function update(c: pg.Client, plan: Plan, args: PlanArgs): Promise<PlanSummary> {
  return (await callPlan(c, U, 'update', plan.task, { plan: plan.id, ...args })).plan;
}

/** Expects an update of `plan` from its creating task to be refused with `code`. */
function refused(c: pg.Client, plan: Plan, args: PlanArgs, code: string): Promise<void> {
  const call = { fn: 'update' as const, taskId: plan.task, args: { plan: plan.id, ...args } };
  return expectRefused(c, U, call, code);
}

/** Sets columns of the plan row as the table owner. */
async function setPlan(c: pg.Client, plan: Plan, set: string): Promise<void> {
  await asOwner(c, U, `UPDATE runtime.plan SET ${set} WHERE id = $1`, [plan.id]);
}

/** `task id -> status` of a summary. */
function statuses(summary: PlanSummary): Record<string, string> {
  return Object.fromEntries(summary.tasks.map((task) => [task.id, task.status]));
}

/** `task id -> tainted` of the plan's task rows. */
async function taskTaints(c: pg.Client, plan: Plan): Promise<Record<string, unknown>> {
  const rows = await readPlanTasks(c, U, plan.id);
  return Object.fromEntries(rows.map((row) => [row['id'] as string, row['tainted']]));
}

describe.skipIf(!dbUrl)('plan functions: update (0179, integration)', () => {
  it('replaces the text fields given and leaves the others', async () => {
    await planTx(async (c) => {
      const plan = await start(c, { assumptions: 'The input is UTF-8.' });
      const summary = await update(c, plan, {
        goal: 'The parser accepts any input.',
        out_of_scope: 'The lexer.',
        impact: 'Callers of parse().',
        branch: 'fix/parser',
        request: 'Something else.',
      });
      expect(summary.branch).toBe('fix/parser');
      expect(await readPlan(c, U, plan.id)).toMatchObject({
        request: 'Fix the parser.',
        goal: 'The parser accepts any input.',
        out_of_scope: 'The lexer.',
        assumptions: 'The input is UTF-8.',
        impact: 'Callers of parse().',
        branch: 'fix/parser',
        status: 'open',
        approved_at: null,
      });
      await refused(c, plan, { goal: '' }, 'plan_invalid');
      await refused(c, { ...plan, id: 'not-a-plan-id' }, { goal: 'g' }, 'plan_invalid');
      await refused(c, { ...plan, id: randomUlid() }, { goal: 'g' }, 'plan_not_found');
    });
  });

  it('refuses an update once the plan is paused, shipped or abandoned', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      for (const status of ['paused', 'needs_user', 'shipped', 'abandoned']) {
        await setPlan(c, plan, `status = '${status}'`);
        await refused(c, plan, { goal: 'g' }, 'plan_not_open');
      }
      await setPlan(c, plan, "status = 'ready_to_ship'");
      expect((await update(c, plan, { goal: 'g' })).status).toBe('ready_to_ship');
    });
  });

  it('moves the base only while every task is open and no attempt is recorded', async () => {
    await planTx(async (c) => {
      const plan = await start(c, { base_ref: 'main', base_sha: SHA });
      const moved = await update(c, plan, { base_sha: NEW_SHA });
      expect(moved).toMatchObject({ base_ref: 'main', base_sha: NEW_SHA });
      await setTaskStatus(c, U, plan.id, 't1', 'started');
      await refused(c, plan, { base_sha: SHA }, 'plan_base_locked');
      await refused(c, plan, { base_ref: 'release', goal: 'g' }, 'plan_base_locked');
      await setTaskStatus(c, U, plan.id, 't1', 'open');
      expect((await update(c, plan, { base_ref: 'release' })).base_ref).toBe('release');
      await asOwner(c, U, ATTEMPT_SQL, [plan.id, U]);
      await refused(c, plan, { base_sha: SHA }, 'plan_base_locked');
      expect(await readPlan(c, U, plan.id)).toMatchObject({
        base_ref: 'release',
        base_sha: NEW_SHA,
        goal: 'The parser accepts empty input.',
      });
    });
  });

  it('re-keys a local plan to its remote and moves the repository map', async () => {
    await planTx(async (c) => {
      const plan = await start(c, { repo_key: LOCAL_KEY, repo_label: 'app' });
      await asOwner(
        c,
        U,
        `INSERT INTO runtime.repo_map (user_id, agent_id, repo_key, map) VALUES ($1, $2, $3, 'm')`,
        [U, AGENT, LOCAL_KEY],
      );
      await refused(c, plan, { remote: REMOTE.remote }, 'plan_invalid');
      const summary = await update(c, plan, { ...REMOTE, repo_key: REMOTE_KEY });
      expect(summary).toMatchObject({ repo_key: REMOTE_KEY, repo_label: 'team/app' });
      const maps = await asOwner(c, U, 'SELECT repo_key, map FROM runtime.repo_map');
      expect(maps).toEqual([{ repo_key: REMOTE_KEY, map: 'm' }]);
      await refused(c, plan, { ...REMOTE, repo_key: 'git.example.org/team/x' }, 'plan_invalid');
    });
  });

  it('refuses a remote whose key already has an open plan, and keeps a map the key has', async () => {
    await planTx(async (c) => {
      const remote = await start(c);
      const local = await start(c, { repo_key: LOCAL_KEY, repo_label: 'app' });
      await refused(c, local, { ...REMOTE, repo_key: REMOTE_KEY }, 'plan_open_exists');
      expect((await readPlan(c, U, local.id))['repo_key']).toBe(LOCAL_KEY);
      await setPlan(c, remote, "status = 'shipped'");
      for (const [key, map] of [
        [LOCAL_KEY, 'local map'],
        [REMOTE_KEY, 'remote map'],
      ]) {
        await asOwner(
          c,
          U,
          'INSERT INTO runtime.repo_map (user_id, agent_id, repo_key, map) VALUES ($1, $2, $3, $4)',
          [U, AGENT, key, map],
        );
      }
      expect((await update(c, local, { ...REMOTE, repo_key: REMOTE_KEY })).repo_key).toBe(
        REMOTE_KEY,
      );
      const maps = await asOwner(c, U, 'SELECT repo_key, map FROM runtime.repo_map ORDER BY map');
      expect(maps).toEqual([
        { repo_key: LOCAL_KEY, map: 'local map' },
        { repo_key: REMOTE_KEY, map: 'remote map' },
      ]);
    });
  });

  it('removes, changes, adds and reopens tasks by their status', async () => {
    await planTx(async (c) => {
      const tasks = ['t1', 't2', 't3', 't4', 't5'].map((id) => taskItem(id));
      const plan = await start(c, { tasks });
      await setTaskStatus(c, U, plan.id, 't2', 'started');
      await setTaskStatus(c, U, plan.id, 't3', 'done');
      await asOwner(
        c,
        U,
        `UPDATE runtime.plan_task SET status = 'blocked', block_reason = 'waiting'
          WHERE plan_id = $1 AND id = 't4'`,
        [plan.id],
      );
      const before = await readPlanTasks(c, U, plan.id);
      const change = (id: string): PlanArgs => ({ change_tasks: [{ id, title: 'Renamed' }] });
      const refusals: [PlanArgs, string][] = [
        [{ remove_tasks: ['t2'] }, 'plan_task_state'],
        [{ remove_tasks: ['t1', 't4'] }, 'plan_task_state'],
        [{ remove_tasks: ['nope'] }, 'plan_invalid'],
        [change('t2'), 'plan_task_state'],
        [change('t3'), 'plan_task_state'],
        [{ change_tasks: [{ id: 't1', wave: 9 }] }, 'plan_invalid'],
        [{ change_tasks: [{ id: 't1' }, { id: 't1' }] }, 'plan_invalid'],
        [{ reopen_tasks: ['t1'] }, 'plan_task_state'],
        [{ reopen_tasks: ['t2'] }, 'plan_task_state'],
        [{ add_tasks: [taskItem('t1')] }, 'plan_invalid'],
        [{ remove_tasks: ['t1'], goal: 'Changed.', reopen_tasks: ['t2'] }, 'plan_task_state'],
      ];
      for (const [args, code] of refusals) await refused(c, plan, args, code);
      expect(await readPlanTasks(c, U, plan.id)).toEqual(before);
      expect((await readPlan(c, U, plan.id))['goal']).toBe('The parser accepts empty input.');

      const summary = await update(c, plan, {
        remove_tasks: ['t1'],
        change_tasks: [
          { id: 't4', title: 'Renamed', wave: 3 },
          { id: 't5', files: ['a.ts', 'b.ts'] },
        ],
        add_tasks: [taskItem('t1', { title: 'Added again' }), taskItem('t6', { wave: 2 })],
        reopen_tasks: ['t3', 't4'],
      });
      expect(summary.tasks.map((task) => [task.id, task.wave, task.title, task.status])).toEqual([
        ['t2', 1, 'Task t2', 'started'],
        ['t3', 1, 'Task t3', 'open'],
        ['t5', 1, 'Task t5', 'open'],
        ['t1', 1, 'Added again', 'open'],
        ['t6', 2, 'Task t6', 'open'],
        ['t4', 3, 'Renamed', 'open'],
      ]);
      const rows = await readPlanTasks(c, U, plan.id);
      expect(rows.find((row) => row['id'] === 't4')).toMatchObject({ block_reason: null });
      expect(rows.find((row) => row['id'] === 't5')).toMatchObject({ files: ['a.ts', 'b.ts'] });
    });
  });

  it('returns a ready_to_ship plan to open when a task is reopened', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      await setTaskStatus(c, U, plan.id, 't1', 'done');
      await setTaskStatus(c, U, plan.id, 't2', 'done');
      await setPlan(c, plan, "status = 'ready_to_ship'");
      const summary = await update(c, plan, { reopen_tasks: ['t2'] });
      expect(summary.status).toBe('open');
      expect(statuses(summary)).toEqual({ t1: 'done', t2: 'open' });
    });
  });

  it('only adds risk flags, and needs the approval again for each one added', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const unset = await update(c, plan, { risk: { deletes_data: false } });
      expect(unset.approval_required).toBe(false);
      expect((await readPlan(c, U, plan.id))['risk']).toEqual({});
      await setPlan(c, plan, 'approved_at = now()');
      const added = await update(c, plan, { risk: { deletes_data: true } });
      expect(added).toMatchObject({ approval_required: true, approved: false });
      const stored = { risk: { deletes_data: true }, approval_required: true, approved_at: null };
      expect(await readPlan(c, U, plan.id)).toMatchObject(stored);

      await setPlan(c, plan, 'approved_at = now()');
      const before = await readPlan(c, U, plan.id);
      const lowered = { risk: { deletes_data: false, changes_stored_format: true }, goal: 'g' };
      await refused(c, plan, lowered, 'plan_needs_approval');
      expect(await readPlan(c, U, plan.id)).toEqual(before);
      const kept = await update(c, plan, { risk: { changes_public_contract: false } });
      expect(kept).toMatchObject({ approval_required: true, approved: true });

      const more = await update(c, plan, { risk: { changes_stored_format: true } });
      expect(more).toMatchObject({ approval_required: true, approved: false });
      expect((await readPlan(c, U, plan.id))['risk']).toEqual({
        deletes_data: true,
        changes_stored_format: true,
      });
      await refused(c, plan, { risk: { other: true } }, 'plan_invalid');
    });
  });

  it('needs the approval again after any task change', async () => {
    await planTx(async (c) => {
      const plan = await start(c, { risk: { deletes_data: true } });
      await setPlan(c, plan, 'approved_at = now()');
      // 0184 part F: a fingerprinted field (goal) change clears the approval.
      expect((await update(c, plan, { goal: 'Reworded.' })).approved).toBe(false);
      await setPlan(c, plan, 'approved_at = now()');
      expect((await readPlan(c, U, plan.id))['approved_at']).not.toBeNull();
      const changed = await update(c, plan, { add_tasks: [taskItem('t3')] });
      expect(changed).toMatchObject({ approval_required: true, approved: false });
    });
  });

  it('marks what a tainted update writes and never clears a tainted flag', async () => {
    await planTx(async (c) => {
      const plan = await start(c, { tasks: ['t1', 't2', 't3'].map((id) => taskItem(id)) });
      const tainted = await seedTask(c, U, AGENT, ['web']);
      await callPlan(c, U, 'update', tainted, {
        plan: plan.id,
        change_tasks: [{ id: 't2', title: 'From the web' }],
        add_tasks: [taskItem('t4')],
      });
      expect((await readPlan(c, U, plan.id))['tainted']).toBe(true);
      const marked = { t1: false, t2: true, t3: false, t4: true };
      expect(await taskTaints(c, plan)).toEqual(marked);

      await update(c, plan, {
        goal: 'Clean text.',
        change_tasks: [{ id: 't2', title: 'Clean title' }],
        add_tasks: [taskItem('t5')],
      });
      expect((await readPlan(c, U, plan.id))['tainted']).toBe(true);
      expect(await taskTaints(c, plan)).toEqual({ ...marked, t5: false });
    });
  });

  it('taints the plan row on an update with p_tainted true that changes no task', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      await callPlan(c, U, 'update', plan.task, { plan: plan.id, goal: 'g' }, true);
      expect((await readPlan(c, U, plan.id))['tainted']).toBe(true);
      expect(await taskTaints(c, plan)).toEqual({ t1: false, t2: false });
    });
  });
});
