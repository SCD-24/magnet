import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { dbUrl, fixture } from './__fixtures__/db.js';
import {
  asOwner,
  callPlan,
  createArgs,
  expectRefused,
  type PlanArgs,
  type PlanSummary,
  readPlan,
  seedTask,
  planTx,
} from './__fixtures__/plan.js';

const U = fixture('NA');
const AGENT = fixture('NB');
const QUESTION = 'Which base?';

const LEAVING: [string, string][] = [
  ['open', 'pause'],
  ['paused', 'resume'],
  ['needs_user', 'resume'],
  ['open', 'abandon'],
  ['paused', 'abandon'],
  ['needs_user', 'abandon'],
  ['ready_to_ship', 'abandon'],
  ['abandoned', 'abandon'],
  ['shipped', 'reopen'],
  ['abandoned', 'reopen'],
  ['ready_to_ship', 'reopen'],
];

interface Plan {
  task: string;
  id: string;
}

async function start(c: pg.Client): Promise<Plan> {
  const task = await seedTask(c, U, AGENT);
  const res = await callPlan(c, U, 'create', task, createArgs());
  return { task, id: res.plan.id };
}

async function move(c: pg.Client, plan: Plan, args: PlanArgs): Promise<PlanSummary> {
  return (await callPlan(c, U, 'state', plan.task, { plan: plan.id, ...args })).plan;
}

async function userMove(c: pg.Client, plan: Plan, args: PlanArgs): Promise<PlanSummary> {
  const task = await seedTask(c, U, AGENT, [], { requestedBy: 'user', late: true });
  return move(c, { ...plan, task }, args);
}

async function setRow(c: pg.Client, plan: Plan, status: string, question: string): Promise<void> {
  const sql = 'UPDATE runtime.plan SET status = $2, question = $3 WHERE id = $1';
  await asOwner(c, U, sql, [plan.id, status, question]);
}

describe.skipIf(!dbUrl)('plan functions: the question of a plan state (0180, integration)', () => {
  it('stores the question of needs_user and keeps it while a reopen is refused', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const asked = await move(c, plan, { to: 'needs_user', question: QUESTION });
      expect(asked).toMatchObject({ status: 'needs_user', question: QUESTION });
      const args = { plan: plan.id, to: 'reopen' };
      await expectRefused(c, U, { fn: 'state', taskId: plan.task, args }, 'plan_not_open');
      expect(await readPlan(c, U, plan.id)).toMatchObject({
        status: 'needs_user',
        question: QUESTION,
      });
    });
  });

  it('clears the question on resume', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      await move(c, plan, { to: 'needs_user', question: QUESTION });
      const resumed = await userMove(c, plan, { to: 'resume' });
      expect(resumed).toMatchObject({ status: 'open', question: null });
      expect((await readPlan(c, U, plan.id))['question']).toBeNull();
    });
  });

  it('leaves no question on a plan that is abandoned from needs_user and reopened', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      await move(c, plan, { to: 'needs_user', question: QUESTION });
      const abandoned = await move(c, plan, { to: 'abandon' });
      expect(abandoned).toMatchObject({ status: 'abandoned', question: null });
      const reopened = await userMove(c, plan, { to: 'reopen' });
      expect(reopened).toMatchObject({ status: 'open', question: null });
      expect((await readPlan(c, U, plan.id))['question']).toBeNull();
    });
  });

  it('clears a question on every transition whose target is not needs_user', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      for (const [from, to] of LEAVING) {
        await setRow(c, plan, from, QUESTION);
        const leave = from === 'needs_user' && to === 'resume' ? userMove : move;
        const summary = await leave(c, plan, { to, question: 'Ignored?' });
        expect(summary, `${from} to ${to}`).toMatchObject({ question: null });
      }
    });
  });
});
