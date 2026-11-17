import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { dbUrl, fixture, randomUlid } from './__fixtures__/db.js';
import {
  asOwner,
  callPlan,
  createArgs,
  expectRefused,
  type PlanSummary,
  seedSubAgent,
  seedTask,
  planTx,
} from './__fixtures__/plan.js';

const U = fixture('XA');
const AGENT = fixture('XB');

const SECOND_SUB_AGENT_SQL = `INSERT INTO runtime.sub_agent (id, user_id, agent_id, parent_task_id,
    root_task_id, child_task_id, depth, name, brief, tools_ceiling, status, plan_id, plan_task_id)
  VALUES ($1, $2, $3, $4, $4, $5, 1, 'n', 'b', '[]', 'running', $6, 't1')`;

/** Creates a plan from a fresh lead task of AGENT under U; returns the plan. */
async function createPlan(c: pg.Client): Promise<PlanSummary> {
  const lead = await seedTask(c, U, AGENT);
  const res = await callPlan<{ plan: PlanSummary }>(c, U, 'create', lead, createArgs());
  return res.plan;
}

/** Adds a second sub-agent row, under its own parent, for the child task `child`. */
async function addSecondSubAgent(c: pg.Client, child: string, planId: string): Promise<void> {
  await asOwner(c, U, SECOND_SUB_AGENT_SQL, [randomUlid(), U, AGENT, randomUlid(), child, planId]);
}

describe.skipIf(!dbUrl)(
  'plan functions: the sub-agent row of the caller (0179, integration)',
  () => {
    it('refuses a task that more than one sub-agent row claims as its child', async () => {
      await planTx(async (c) => {
        const plan = await createPlan(c);
        const child = await seedSubAgent(c, U, AGENT);
        await addSecondSubAgent(c, child, plan.id);
        const update = { plan: plan.id, goal: 'Changed by an ambiguous caller.' };
        await expectRefused(
          c,
          U,
          { fn: 'update', taskId: child, args: update },
          'plan_task_unknown',
        );
        const args = createArgs({ repo_key: 'git.example.org/team/other' });
        await expectRefused(c, U, { fn: 'create', taskId: child, args }, 'plan_task_unknown');
      });
    });

    it('treats a task with one sub-agent row as that sub-agent', async () => {
      await planTx(async (c) => {
        const plan = await createPlan(c);
        const sub = await seedSubAgent(c, U, AGENT, { planId: plan.id, planTaskId: 't1' });
        const update = { plan: plan.id, goal: 'Changed by a sub-agent.' };
        await expectRefused(c, U, { fn: 'update', taskId: sub, args: update }, 'plan_lead_only');
      });
    });

    it('treats a task with no sub-agent row as an ordinary task', async () => {
      await planTx(async (c) => {
        const plan = await createPlan(c);
        const later = await seedTask(c, U, AGENT);
        const res = await callPlan(c, U, 'update', later, { plan: plan.id, goal: 'Continued.' });
        expect(res.plan.id).toBe(plan.id);
      });
    });
  },
);
