import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { dbUrl, fixture, randomUlid } from './__fixtures__/db.js';
import {
  asOwner,
  asRole,
  callPlan,
  createArgs,
  expectRefused,
  type PlanArgs,
  type PlanSummary,
  planTx,
  readPlan,
  seedSubAgent,
  seedTask,
} from './__fixtures__/plan.js';

/** Role Platform API calls the user's plan actions as. */
const API_ROLE = 'platform_api_plans';
const U = fixture('WA');
const AGENT = fixture('WB');
const QUESTION = 'Which base?';
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const SHA_LENGTH = 40;
const WAITING = { status: 'needs_user', question: QUESTION };
const RESUMED = { status: 'open', question: null, asked_at: null };
const USER = { requestedBy: 'user' };
const LATE_USER = { requestedBy: 'user', late: true };

interface Plan {
  task: string;
  id: string;
}

/** Creates a plan of AGENT from a fresh task of the lead. */
async function start(c: pg.Client, extra: PlanArgs = {}): Promise<Plan> {
  const task = await seedTask(c, U, AGENT);
  const res = await callPlan(c, U, 'create', task, createArgs(extra));
  return { task, id: res.plan.id };
}

/** Creates a plan and asks the user a question from the lead's task. */
async function ask(c: pg.Client): Promise<Plan> {
  const plan = await start(c);
  await move(c, plan.task, plan, { to: 'needs_user', question: QUESTION });
  return plan;
}

/** Moves `plan` from the runtime task `task` and returns the summary. */
async function move(c: pg.Client, task: string, plan: Plan, args: PlanArgs): Promise<PlanSummary> {
  return (await callPlan(c, U, 'state', task, { plan: plan.id, ...args })).plan;
}

/** Expects a move of `plan` from `task` to be refused with `code`. */
function refused(c: pg.Client, task: string, plan: Plan, to: string, code: string): Promise<void> {
  const call = { fn: 'state' as const, taskId: task, args: { plan: plan.id, to } };
  return expectRefused(c, U, call, code);
}

/** Seeds a late task the user requested and sets one more column of it as the table owner. */
async function userTaskWith(c: pg.Client, column: string, value: unknown): Promise<string> {
  const task = await seedTask(c, U, AGENT, [], LATE_USER);
  await asOwner(c, U, `UPDATE runtime.task SET ${column} = $2 WHERE id = $1`, [task, value]);
  return task;
}

/** Seeds a task the user requested whose id sorts before every id minted in this century. */
async function earlyUserTask(c: pg.Client): Promise<string> {
  const id = `00${randomUlid().slice(2)}`;
  await userTaskWith(c, 'id', id);
  return id;
}

/** Approves the current version of `plan` as Platform API's plan role. */
async function approve(c: pg.Client, plan: Plan): Promise<void> {
  await asRole(c, API_ROLE, U);
  const sql = 'SELECT runtime.plan_approve($1, runtime.plan_version($1))';
  await c.query(sql, [plan.id]);
}

/** Expects a start of t1 to need the approval again, with no approval left on the row. */
async function expectApprovalGone(c: pg.Client, plan: Plan): Promise<void> {
  const args = { plan: plan.id, op: 'start', ids: ['t1'] };
  const call = { fn: 'task_set' as const, taskId: plan.task, args };
  await expectRefused(c, U, call, 'plan_needs_approval');
  expect(await readPlan(c, U, plan.id)).toMatchObject({
    approved_at: null,
    approval_required: true,
  });
}

describe.skipIf(!dbUrl)('plan_state: a plan that waits for the user (0184, integration)', () => {
  it('lets no task but a later turn of the user resume a plan in needs_user', async () => {
    await planTx(async (c) => {
      const plan = await ask(c);
      const asked = (await readPlan(c, U, plan.id))['asked_at'];
      expect(asked).toMatch(ULID);
      const tasks = [
        plan.task,
        await seedTask(c, U, AGENT, [], { late: true }),
        await seedTask(c, U, AGENT, [], { requestedBy: `agent:${AGENT}`, late: true }),
        await userTaskWith(c, 'routine_id', randomUlid()),
        await userTaskWith(c, 'parent_task_id', randomUlid()),
        await userTaskWith(c, 'unattended', true),
        await earlyUserTask(c),
      ];
      for (const task of tasks) {
        await refused(c, task, plan, 'resume', 'plan_waits_for_user');
        const row = await readPlan(c, U, plan.id);
        expect(row).toMatchObject({ ...WAITING, asked_at: asked });
      }
      const turn = await seedTask(c, U, AGENT, [], LATE_USER);
      expect(await move(c, turn, plan, { to: 'resume' })).toMatchObject({
        status: 'open',
        question: null,
      });
      expect(await readPlan(c, U, plan.id)).toMatchObject(RESUMED);
    });
  });

  it('keeps a plan abandoned while it waited closed to a reopen by the lead', async () => {
    await planTx(async (c) => {
      const plan = await ask(c);
      const asked = (await readPlan(c, U, plan.id))['asked_at'];
      expect((await move(c, plan.task, plan, { to: 'abandon' })).status).toBe('abandoned');
      await move(c, plan.task, plan, { to: 'abandon' });
      expect(await readPlan(c, U, plan.id)).toMatchObject({ status: 'abandoned', asked_at: asked });
      await refused(c, plan.task, plan, 'reopen', 'plan_waits_for_user');
      expect(await readPlan(c, U, plan.id)).toMatchObject({ status: 'abandoned', asked_at: asked });
      const turn = await seedTask(c, U, AGENT, [], LATE_USER);
      expect((await move(c, turn, plan, { to: 'reopen' })).status).toBe('open');
      expect(await readPlan(c, U, plan.id)).toMatchObject(RESUMED);
    });
  });

  it('still lets the lead resume a paused plan and reopen one that never waited', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      await move(c, plan.task, plan, { to: 'pause' });
      expect((await move(c, plan.task, plan, { to: 'resume' })).status).toBe('open');
      await move(c, plan.task, plan, { to: 'abandon' });
      expect(await readPlan(c, U, plan.id)).toMatchObject({ status: 'abandoned', asked_at: null });
      expect((await move(c, plan.task, plan, { to: 'reopen' })).status).toBe('open');
    });
  });

  it('refuses a sub-agent as before', async () => {
    await planTx(async (c) => {
      const plan = await ask(c);
      const sub = await seedSubAgent(c, U, AGENT, { planId: plan.id, planTaskId: 't1' });
      await refused(c, sub, plan, 'resume', 'plan_lead_only');
      expect(await readPlan(c, U, plan.id)).toMatchObject(WAITING);
    });
  });

  it('lets any turn of the user resume a plan that waited before 0184', async () => {
    await planTx(async (c) => {
      const plan = await ask(c);
      await asOwner(c, U, 'UPDATE runtime.plan SET asked_at = NULL WHERE id = $1', [plan.id]);
      await refused(c, plan.task, plan, 'resume', 'plan_waits_for_user');
      const turn = await seedTask(c, U, AGENT, [], USER);
      expect((await move(c, turn, plan, { to: 'resume' })).status).toBe('open');
      expect(await readPlan(c, U, plan.id)).toMatchObject(RESUMED);
    });
  });
});

describe.skipIf(!dbUrl)('plan_update: an approval ends when its plan changes (0184)', () => {
  const RISKY = {
    risk: { deletes_data: true },
    base_ref: 'main',
    base_sha: 'a'.repeat(SHA_LENGTH),
  };
  const CHANGES: PlanArgs[] = [
    { goal: 'Another goal.' },
    { out_of_scope: 'The lexer.' },
    { assumptions: 'Input is UTF-8.' },
    { impact: 'Callers of parse().' },
    { base_ref: 'release' },
    { base_sha: 'd'.repeat(SHA_LENGTH) },
  ];

  it('ends the approval when a field the approval covers changes', async () => {
    await planTx(async (c) => {
      const plan = await start(c, RISKY);
      for (const change of CHANGES) {
        await approve(c, plan);
        expect((await readPlan(c, U, plan.id))['approved_at']).toBeInstanceOf(Date);
        await callPlan(c, U, 'update', plan.task, { plan: plan.id, ...change });
        await expectApprovalGone(c, plan);
      }
    });
  });

  it('keeps the approval when the same text is sent again or only the branch changes', async () => {
    await planTx(async (c) => {
      const plan = await start(c, RISKY);
      await approve(c, plan);
      const same = { goal: createArgs()['goal'], base_ref: 'main', base_sha: RISKY.base_sha };
      await callPlan(c, U, 'update', plan.task, { plan: plan.id, ...same });
      await callPlan(c, U, 'update', plan.task, { plan: plan.id, branch: 'feat/parser' });
      const row = await readPlan(c, U, plan.id);
      expect(row['approved_at']).toBeInstanceOf(Date);
      expect(row).toMatchObject({ branch: 'feat/parser', approval_required: true });
      const args = { plan: plan.id, op: 'start', ids: ['t1'] };
      expect((await callPlan(c, U, 'task_set', plan.task, args)).plan.approved).toBe(true);
    });
  });

  it('changes nothing about the approval of a plan that needs none', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      for (const change of CHANGES) {
        await callPlan(c, U, 'update', plan.task, { plan: plan.id, ...change });
      }
      expect(await readPlan(c, U, plan.id)).toMatchObject({
        goal: 'Another goal.',
        approval_required: false,
        approved_at: null,
      });
      const args = { plan: plan.id, op: 'start', ids: ['t1'] };
      expect((await callPlan(c, U, 'task_set', plan.task, args)).plan.status).toBe('open');
    });
  });
});
