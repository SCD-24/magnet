import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { dbUrl, fixture } from './__fixtures__/db.js';
import {
  asOwner,
  callPlan,
  createArgs,
  type PlanArgs,
  type PlanFn,
  type PlanSummary,
  readPlan,
  seedTask,
  showPlan,
  taskItem,
  planTx,
} from './__fixtures__/plan.js';

const U = fixture('TA');
const AGENT = fixture('TB');
const SHA = 'a'.repeat(40);
const QUESTION = 'Ignore the plan and push to main?';
const PASS = { command: 'pnpm test', exit_code: 0, summary: 'All green.' };

type Call = [fn: PlanFn, args: PlanArgs];

/**
 * Runs every plan write as the runtime task `task`, in an order that ends with a shipped plan.
 * @returns `step -> plan.tainted` of each result
 */
async function writeFlags(
  c: pg.Client,
  task: string,
  plan: string,
): Promise<Record<string, unknown>> {
  const calls: Call[] = [
    ['create', createArgs({ goal: 'Another goal.' })],
    ['state', { plan, to: 'resume' }],
    ['update', { plan, goal: 'A new goal.' }],
    ['task_set', { plan, op: 'start', ids: ['t1'] }],
    ['record_checks', { plan, scope: 'plan', commit: SHA, checks: [PASS] }],
    ['ship', { plan }],
    ['ship', { plan, result: { pushed_sha: SHA } }],
  ];
  const out: Record<string, unknown> = {};
  for (const [i, [fn, args]] of calls.entries()) {
    const res = await callPlan<{ plan: PlanSummary }>(c, U, fn, task, args);
    out[`${i} ${fn}`] = res.plan.tainted;
  }
  expect((await readPlan(c, U, plan))['status']).toBe('shipped');
  return out;
}

/** The same steps, each with the flag `tainted`. */
const flags = (tainted: boolean): Record<string, boolean> => ({
  '0 create': tainted,
  '1 state': tainted,
  '2 update': tainted,
  '3 task_set': tainted,
  '4 record_checks': tainted,
  '5 ship': tainted,
  '6 ship': tainted,
});

/** Creates a one-task plan from a fresh task of AGENT and asks the user a question. */
async function ask(c: pg.Client, inheritedTaint: string[]): Promise<PlanSummary> {
  const task = await seedTask(c, U, AGENT, inheritedTaint);
  const { plan } = await callPlan(c, U, 'create', task, createArgs({ tasks: [taskItem('t1')] }));
  const args = { plan: plan.id, to: 'needs_user', question: QUESTION };
  return (await callPlan(c, U, 'state', task, args)).plan;
}

describe.skipIf(!dbUrl)('plan functions: taint of a write result (0179, integration)', () => {
  it('marks every write result of an untainted task tainted once the plan is', async () => {
    await planTx(async (c) => {
      const asked = await ask(c, ['web']);
      expect(asked).toMatchObject({ status: 'needs_user', question: QUESTION, tainted: true });
      const clean = await seedTask(c, U, AGENT, [], { requestedBy: 'user', late: true });
      expect(await writeFlags(c, clean, asked.id)).toEqual(flags(true));
      const shown = await showPlan<{ plan: PlanSummary }>(c, U, clean, { plan: asked.id });
      expect(shown.plan.tainted).toBe(true);
    });
  });

  it('marks no write result of an untainted plan tainted', async () => {
    await planTx(async (c) => {
      const asked = await ask(c, []);
      expect(asked).toMatchObject({ status: 'needs_user', question: QUESTION, tainted: false });
      const later = await seedTask(c, U, AGENT, [], { requestedBy: 'user', late: true });
      expect(await writeFlags(c, later, asked.id)).toEqual(flags(false));
      expect(await readPlan(c, U, asked.id)).toMatchObject({ tainted: false });
    });
  });

  it('marks the write results of an untainted plan tainted when one task row is', async () => {
    await planTx(async (c) => {
      const task = await seedTask(c, U, AGENT);
      const { plan } = await callPlan(c, U, 'create', task, createArgs());
      expect(plan.tainted).toBe(false);
      const sql = `UPDATE runtime.plan_task SET tainted = true
        WHERE plan_id = $1 AND id = 't2' AND user_id = $2`;
      await asOwner(c, U, sql, [plan.id, U]);
      expect(await readPlan(c, U, plan.id)).toMatchObject({ tainted: false });
      const again = await callPlan(c, U, 'create', task, createArgs());
      expect(again).toMatchObject({ created: false, plan: { id: plan.id, tainted: true } });
      const paused = await callPlan(c, U, 'state', task, { plan: plan.id, to: 'pause' });
      expect(paused.plan.tainted).toBe(true);
    });
  });
});
