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
  seedSubAgent,
  seedTask,
  planTx,
} from './__fixtures__/plan.js';

const U = fixture('JA');
const AGENT = fixture('JB');
const TEXT_OVER_MAX = 4001;

/** Every transition `plan_state` allows: the status before, the target, the status after. */
const ALLOWED: [string, string, string][] = [
  ['open', 'pause', 'paused'],
  ['paused', 'resume', 'open'],
  ['open', 'needs_user', 'needs_user'],
  ['paused', 'needs_user', 'needs_user'],
  ['open', 'abandon', 'abandoned'],
  ['paused', 'abandon', 'abandoned'],
  ['needs_user', 'abandon', 'abandoned'],
  ['ready_to_ship', 'abandon', 'abandoned'],
  ['abandoned', 'abandon', 'abandoned'],
  ['shipped', 'reopen', 'open'],
  ['abandoned', 'reopen', 'open'],
  ['ready_to_ship', 'reopen', 'open'],
];

/** Transitions `plan_state` refuses: the status before and the target. */
const REFUSED: [string, string][] = [
  ['paused', 'pause'],
  ['needs_user', 'pause'],
  ['ready_to_ship', 'pause'],
  ['open', 'resume'],
  ['shipped', 'resume'],
  ['needs_user', 'needs_user'],
  ['ready_to_ship', 'needs_user'],
  ['shipped', 'abandon'],
  ['open', 'reopen'],
  ['paused', 'reopen'],
];

interface Plan {
  task: string;
  id: string;
}

/** Creates a plan from a fresh task of AGENT. */
async function start(c: pg.Client, extra: PlanArgs = {}): Promise<Plan> {
  const task = await seedTask(c, U, AGENT);
  const res = await callPlan(c, U, 'create', task, createArgs(extra));
  return { task, id: res.plan.id };
}

/** Sets the status of the plan row as the table owner. */
async function setStatus(c: pg.Client, plan: Plan, status: string): Promise<void> {
  await asOwner(c, U, 'UPDATE runtime.plan SET status = $2 WHERE id = $1', [plan.id, status]);
}

/** Moves `plan` to `to` from the runtime task `task` and returns the summary. */
async function move(c: pg.Client, task: string, plan: Plan, args: PlanArgs): Promise<PlanSummary> {
  return (await callPlan(c, U, 'state', task, { plan: plan.id, ...args })).plan;
}

/** Expects a state change of `plan` from the runtime task `task` to be refused with `code`. */
function refused(
  c: pg.Client,
  task: string,
  plan: Plan,
  args: PlanArgs,
  code: string,
): Promise<void> {
  const call = { fn: 'state' as const, taskId: task, args: { plan: plan.id, ...args } };
  return expectRefused(c, U, call, code);
}

describe.skipIf(!dbUrl)('plan functions: state (0180, integration)', () => {
  it('makes every transition of the state table', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      for (const [from, to, after] of ALLOWED) {
        await setStatus(c, plan, from);
        const reason = `${from} to ${to}`;
        const summary = await move(c, plan.task, plan, { to, reason, question: 'Which one?' });
        expect(summary).toMatchObject({ id: plan.id, status: after, status_reason: reason });
      }
      expect((await move(c, plan.task, plan, { to: 'pause' })).status_reason).toBeNull();
    });
  });

  it('refuses every other transition and a target it does not know', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      for (const [from, to] of REFUSED) {
        await setStatus(c, plan, from);
        await refused(c, plan.task, plan, { to, question: 'q' }, 'plan_not_open');
        expect(await readPlan(c, U, plan.id)).toMatchObject({ status: from, status_reason: null });
      }
      await setStatus(c, plan, 'open');
      const invalid: PlanArgs[] = [
        {},
        { to: 'ship' },
        { to: 'shipped' },
        { to: 'pause', reason: '' },
        { to: 'pause', reason: 'r'.repeat(TEXT_OVER_MAX) },
      ];
      for (const args of invalid) await refused(c, plan.task, plan, args, 'plan_invalid');
      await refused(c, plan.task, { ...plan, id: 'x' }, { to: 'pause' }, 'plan_invalid');
    });
  });

  it('refuses a resume of a plan in needs_user from the task of the lead', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      await setStatus(c, plan, 'needs_user');
      await refused(c, plan.task, plan, { to: 'resume' }, 'plan_waits_for_user');
      expect((await readPlan(c, U, plan.id))['status']).toBe('needs_user');
    });
  });

  it('needs a question for needs_user, stores it, and clears it on resume', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      await refused(c, plan.task, plan, { to: 'needs_user' }, 'plan_invalid');
      await refused(c, plan.task, plan, { to: 'needs_user', question: '' }, 'plan_invalid');
      const long = 'q'.repeat(TEXT_OVER_MAX);
      await refused(c, plan.task, plan, { to: 'needs_user', question: long }, 'plan_invalid');
      const asked = await move(c, plan.task, plan, { to: 'needs_user', question: 'Which base?' });
      expect(asked).toMatchObject({ status: 'needs_user', question: 'Which base?' });
      expect(await readPlan(c, U, plan.id)).toMatchObject({ question: 'Which base?' });
      const user = await seedTask(c, U, AGENT, [], { requestedBy: 'user', late: true });
      const resumed = await move(c, user, plan, { to: 'resume', reason: 'Answered.' });
      expect(resumed).toMatchObject({ status: 'open', question: null, status_reason: 'Answered.' });
    });
  });

  it('refuses to reopen a closed plan while the repo key has another open plan', async () => {
    await planTx(async (c) => {
      for (const closed of ['shipped', 'abandoned']) {
        const first = await start(c);
        await setStatus(c, first, closed);
        const second = await start(c);
        expect(second.id).not.toBe(first.id);
        await refused(c, first.task, first, { to: 'reopen' }, 'plan_open_exists');
        expect((await readPlan(c, U, first.id))['status']).toBe(closed);
        await move(c, second.task, second, { to: 'abandon' });
        expect((await move(c, first.task, first, { to: 'reopen' })).status).toBe('open');
        await move(c, first.task, first, { to: 'abandon' });
      }
    });
  });

  it('refuses a state change from a sub-agent and from a reviewer', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const link = { planId: plan.id, planTaskId: 't1' };
      const sub = await seedSubAgent(c, U, AGENT, link);
      const reviewer = await seedSubAgent(c, U, AGENT, { ...link, reviewId: fixture('JR') });
      const unlinked = await seedSubAgent(c, U, AGENT);
      for (const task of [sub, reviewer, unlinked]) {
        for (const to of ['pause', 'abandon', 'needs_user']) {
          await refused(c, task, plan, { to, question: 'q' }, 'plan_lead_only');
        }
      }
      expect((await readPlan(c, U, plan.id))['status']).toBe('open');
    });
  });

  it('marks the plan row when a tainted task changes the state, and never clears it', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      await move(c, plan.task, plan, { to: 'pause', reason: 'Clean reason.' });
      expect((await readPlan(c, U, plan.id))['tainted']).toBe(false);
      const web = await seedTask(c, U, AGENT, ['web']);
      await move(c, web, plan, { to: 'resume', reason: 'The page said go.' });
      expect((await readPlan(c, U, plan.id))['tainted']).toBe(true);
      await move(c, plan.task, plan, { to: 'needs_user', question: 'Clean question?' });
      expect((await readPlan(c, U, plan.id))['tainted']).toBe(true);

      const flagged = await start(c, { repo_key: 'git.example.org/team/other' });
      await callPlan(c, U, 'state', flagged.task, { plan: flagged.id, to: 'pause' }, true);
      expect((await readPlan(c, U, flagged.id))['tainted']).toBe(true);
    });
  });
});
