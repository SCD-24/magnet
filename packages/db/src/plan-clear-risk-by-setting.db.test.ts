import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { dbUrl, fixture, randomUlid } from './__fixtures__/db.js';
import {
  asRole,
  callPlan,
  createArgs,
  type PlanArgs,
  planTx,
  readPlan,
  seedTask,
} from './__fixtures__/plan.js';

const U = fixture('PK');
const API_ROLE = 'platform_api_plans';
const PUT_SQL = "SELECT runtime.dev_setting_put($1, $2, $3::jsonb, '[]'::jsonb)";
const VERSION_SQL = 'SELECT runtime.plan_version($1) AS r';
const APPROVE_SQL = 'SELECT runtime.plan_approve($1, $2) AS r';
const CLEAR_SQL = 'SELECT runtime.plan_clear_risk($1, $2::text[], $3) AS r';
const RISKY = { risk: { deletes_data: true } };
const TWO_FLAGS = { risk: { deletes_data: true, changes_stored_format: true } };

interface Plan {
  task: string;
  id: string;
}

interface Cleared {
  risk: Record<string, boolean>;
  approval_required: boolean;
}

/** Runs one statement as the Platform API's plan role under U and returns its `r`. */
async function api<T>(c: pg.Client, sql: string, params: unknown[]): Promise<T> {
  await asRole(c, API_ROLE, U);
  return (await c.query<{ r: T }>(sql, params)).rows[0]!.r;
}

/** Writes the settings `set` of a new agent as the user and returns the agent. */
async function agentWith(c: pg.Client, set: PlanArgs): Promise<string> {
  const agent = randomUlid();
  if (Object.keys(set).length > 0) await api(c, PUT_SQL, ['agent', agent, JSON.stringify(set)]);
  return agent;
}

/** Creates a plan (two tasks) of `agent` and returns it. */
async function create(c: pg.Client, agent: string, extra: PlanArgs): Promise<Plan> {
  const task = await seedTask(c, U, agent);
  const res = await callPlan(c, U, 'create', task, createArgs(extra));
  return { task, id: res.plan.id };
}

/** Approves the current version of `plan` as the user. */
async function approve(c: pg.Client, plan: Plan): Promise<void> {
  const v = await api<string>(c, VERSION_SQL, [plan.id]);
  await api(c, APPROVE_SQL, [plan.id, v]);
}

/** Clears `flags` of the current version of `plan`; returns the answer and the row after it. */
async function clear(c: pg.Client, plan: Plan, flags: string[]) {
  const v = await api<string>(c, VERSION_SQL, [plan.id]);
  const res = await api<Cleared>(c, CLEAR_SQL, [plan.id, flags, v]);
  return { res, row: await readPlan(c, U, plan.id) };
}

/** Starts t1 of `plan` as its lead; the start refuses a plan that waits for approval. */
function startT1(c: pg.Client, plan: Plan): Promise<unknown> {
  return callPlan(c, U, 'task_set', plan.task, { plan: plan.id, op: 'start', ids: ['t1'] });
}

describe.skipIf(!dbUrl)('plan_clear_risk by setting (0214)', () => {
  it("under 'always' keeps an approval and answers what the row stores", async () => {
    await planTx(async (c) => {
      const plan = await create(c, await agentWith(c, { plan_approval: 'always' }), RISKY);
      await approve(c, plan);
      const { res, row } = await clear(c, plan, ['deletes_data']);
      expect(res).toEqual({ risk: { deletes_data: false }, approval_required: true });
      expect(row['approval_required']).toBe(res.approval_required);
      expect(row['approved_at']).toBeInstanceOf(Date);
      await startT1(c, plan);
    });
  });

  it("under 'always' a plan still waiting keeps waiting and says so", async () => {
    await planTx(async (c) => {
      const plan = await create(c, await agentWith(c, { plan_approval: 'always' }), RISKY);
      const { res, row } = await clear(c, plan, ['deletes_data']);
      expect(res.approval_required).toBe(true);
      expect(row).toMatchObject({ approval_required: true, approved_at: null });
    });
  });

  it('keeps an approval while the plan holds more than plan_approval_tasks tasks', async () => {
    await planTx(async (c) => {
      const plan = await create(c, await agentWith(c, { plan_approval_tasks: 1 }), RISKY);
      await approve(c, plan);
      const { res, row } = await clear(c, plan, ['deletes_data']);
      expect(res.approval_required).toBe(true);
      expect(row).toMatchObject({ approval_required: true });
      expect(row['approved_at']).toBeInstanceOf(Date);
    });
  });

  it("by default ('risky') clearing the last flag ends the need and the approval", async () => {
    await planTx(async (c) => {
      const plan = await create(c, await agentWith(c, {}), RISKY);
      await approve(c, plan);
      const { res, row } = await clear(c, plan, ['deletes_data']);
      expect(res).toEqual({ risk: { deletes_data: false }, approval_required: false });
      expect(row).toMatchObject({ approval_required: false, approved_at: null });
    });
  });

  it('clearing one of two flags keeps the need and an existing approval', async () => {
    await planTx(async (c) => {
      const plan = await create(c, await agentWith(c, {}), TWO_FLAGS);
      await approve(c, plan);
      const { res, row } = await clear(c, plan, ['deletes_data']);
      expect(res).toEqual({
        risk: { deletes_data: false, changes_stored_format: true },
        approval_required: true,
      });
      expect(row).toMatchObject({ approval_required: true });
      expect(row['approved_at']).toBeInstanceOf(Date);
    });
  });

  it("under 'never' a cleared plan needs no approval, also one that was waiting", async () => {
    await planTx(async (c) => {
      const never = await create(c, await agentWith(c, { plan_approval: 'never' }), RISKY);
      const first = await clear(c, never, ['deletes_data']);
      expect(first.res.approval_required).toBe(false);
      expect(first.row).toMatchObject({ approval_required: false, approved_at: null });

      const agent = await agentWith(c, {});
      const waiting = await create(c, agent, RISKY);
      await api(c, PUT_SQL, ['agent', agent, JSON.stringify({ plan_approval: 'never' })]);
      const later = await clear(c, waiting, ['deletes_data']);
      expect(later.res.approval_required).toBe(false);
      expect(later.row).toMatchObject({ approval_required: false, approved_at: null });
    });
  });
});
