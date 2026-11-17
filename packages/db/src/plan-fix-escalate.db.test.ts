import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { dbUrl, fixture } from './__fixtures__/db.js';
import {
  callPlan,
  createArgs,
  type PlanArgs,
  readPlanTasks,
  seedTask,
  taskItem,
  planTx,
} from './__fixtures__/plan.js';

const U = fixture('KE');
const AGENT = fixture('KF');
const SHA = 'c'.repeat(40);
const ESCALATE_AT = 3;
const PASS = { command: 'pnpm test', exit_code: 0 };
const FAIL = { command: 'pnpm lint', exit_code: 1 };

interface Verified {
  passed: boolean;
  done: string[];
  attempts: Record<string, number>;
  escalate: boolean;
}

interface Plan {
  task: string;
  id: string;
}

/** A plan with the one task t1, started. */
async function startedPlan(c: pg.Client): Promise<Plan> {
  const task = await seedTask(c, U, AGENT);
  const res = await callPlan(c, U, 'create', task, createArgs({ tasks: [taskItem('t1')] }));
  const plan = { task, id: res.plan.id };
  await taskSet(c, plan, { op: 'start', ids: ['t1'] });
  return plan;
}

/** Calls task_set on `plan` as its lead. */
function taskSet(c: pg.Client, plan: Plan, args: PlanArgs): Promise<unknown> {
  return callPlan(c, U, 'task_set', plan.task, { plan: plan.id, ...args });
}

/** Records one passing or failing plan-scope verify. */
function verify(c: pg.Client, plan: Plan, passed: boolean): Promise<Verified> {
  const args = { plan: plan.id, scope: 'plan', commit: SHA, checks: [passed ? PASS : FAIL] };
  return callPlan<Verified>(c, U, 'record_checks', plan.task, args);
}

/** Records `n` failing verifies and returns the last result. */
async function failTimes(c: pg.Client, plan: Plan, n: number): Promise<Verified | undefined> {
  let last: Verified | undefined;
  for (let i = 0; i < n; i += 1) last = await verify(c, plan, false);
  return last;
}

/** The status of t1. */
async function t1Status(c: pg.Client, plan: Plan): Promise<unknown> {
  return (await readPlanTasks(c, U, plan.id))[0]!['status'];
}

describe.skipIf(!dbUrl)('plan_record_checks escalate counts only tasks not done (0181)', () => {
  it('does not escalate a passing verify after three failed ones and marks the task done', async () => {
    await planTx(async (c) => {
      const plan = await startedPlan(c);
      await failTimes(c, plan, ESCALATE_AT);
      const passed = await verify(c, plan, true);
      expect(passed).toMatchObject({ passed: true, done: ['t1'], attempts: { t1: ESCALATE_AT } });
      expect(passed.escalate).toBe(false);
      expect(await t1Status(c, plan)).toBe('done');
    });
  });

  it('escalates the third failed verify of a still-started task', async () => {
    await planTx(async (c) => {
      const plan = await startedPlan(c);
      expect((await failTimes(c, plan, ESCALATE_AT - 1))?.escalate).toBe(false);
      const third = await verify(c, plan, false);
      expect(third).toMatchObject({ passed: false, attempts: { t1: ESCALATE_AT }, escalate: true });
      expect(await t1Status(c, plan)).toBe('started');
    });
  });

  it('does not escalate a passing verify after two failed ones', async () => {
    await planTx(async (c) => {
      const plan = await startedPlan(c);
      await failTimes(c, plan, ESCALATE_AT - 1);
      const passed = await verify(c, plan, true);
      expect(passed).toMatchObject({ passed: true, done: ['t1'], escalate: false });
    });
  });

  it('does not count a block attempt toward escalation', async () => {
    await planTx(async (c) => {
      const plan = await startedPlan(c);
      await taskSet(c, plan, { op: 'block', ids: ['t1'], reason: 'No access.' });
      await taskSet(c, plan, { op: 'start', ids: ['t1'] });
      const second = await failTimes(c, plan, ESCALATE_AT - 1);
      expect(second).toMatchObject({ passed: false, attempts: { t1: ESCALATE_AT - 1 } });
      expect(second?.escalate).toBe(false);
    });
  });
});
