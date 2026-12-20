import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { dbUrl, fixture } from './__fixtures__/db.js';
import {
  asOwner,
  callPlan,
  createArgs,
  expectRefused,
  type PlanArgs,
  planTx,
  readPlan,
  seedTask,
} from './__fixtures__/plan.js';

const U = fixture('RA');
const AGENT = fixture('RB');
const MAX_OPEN_PLANS = 20;
const OPEN_SQL = `SELECT count(*)::int AS n FROM runtime.plan
  WHERE agent_id = $1 AND status NOT IN ('shipped', 'abandoned')`;

const args = (i: number): PlanArgs =>
  createArgs({ repo_key: `git.example.org/team/app-${i}`, tasks: [] });

async function create(c: pg.Client, task: string, i: number): Promise<string> {
  return (await callPlan(c, U, 'create', task, args(i))).plan.id;
}

async function setStatus(c: pg.Client, plan: string, status: string): Promise<void> {
  await asOwner(c, U, 'UPDATE runtime.plan SET status = $2 WHERE id = $1', [plan, status]);
}

async function reopen(c: pg.Client, task: string, plan: string): Promise<string> {
  return (await callPlan(c, U, 'state', task, { plan, to: 'reopen' })).plan.status;
}

async function openPlans(c: pg.Client): Promise<number> {
  return (await asOwner<{ n: number }>(c, U, OPEN_SQL, [AGENT]))[0]!.n;
}

describe.skipIf(!dbUrl)('plan_state: a reopen counts against the cap of open plans (0180)', () => {
  it('refuses the reopen of a closed plan at the cap and allows it below the cap', async () => {
    await planTx(async (c) => {
      const task = await seedTask(c, U, AGENT);
      const plans: string[] = [];
      for (let i = 0; i < MAX_OPEN_PLANS; i += 1) plans.push(await create(c, task, i));
      const [abandoned, shipped, ready] = plans as [string, string, string];
      await setStatus(c, abandoned, 'abandoned');
      await create(c, task, MAX_OPEN_PLANS);
      expect(await openPlans(c)).toBe(MAX_OPEN_PLANS);

      const call = { fn: 'state' as const, taskId: task, args: { plan: abandoned, to: 'reopen' } };
      await expectRefused(c, U, call, 'plan_limit');
      expect(await readPlan(c, U, abandoned)).toMatchObject({ status: 'abandoned' });

      await setStatus(c, ready, 'ready_to_ship');
      expect(await openPlans(c)).toBe(MAX_OPEN_PLANS);
      expect(await reopen(c, task, ready)).toBe('open');

      await setStatus(c, shipped, 'shipped');
      expect(await openPlans(c)).toBe(MAX_OPEN_PLANS - 1);
      expect(await reopen(c, task, abandoned)).toBe('open');
      expect(await openPlans(c)).toBe(MAX_OPEN_PLANS);

      const again = { ...call, args: { plan: shipped, to: 'reopen' } };
      await expectRefused(c, U, again, 'plan_limit');
      expect(await readPlan(c, U, shipped)).toMatchObject({ status: 'shipped' });
    });
  });
});
