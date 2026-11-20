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
  planTx,
  readPlan,
  seedTask,
  taskItem,
} from './__fixtures__/plan.js';

const U = fixture('PR');
const SETTINGS_ROLE = 'platform_api_plans';
const PUT_SQL = "SELECT runtime.dev_setting_put($1, $2, $3::jsonb, '[]'::jsonb)";
const SHA = 'c'.repeat(40);
const OTHER_SHA = 'd'.repeat(40);
const BASE_SHA = 'a'.repeat(40);
const RISK = { risk: { deletes_data: true } };
const PASS = { command: 'pnpm test', exit_code: 0 };
const FAIL = { command: 'pnpm lint', exit_code: 1 };
const REVIEW_SQL = `INSERT INTO runtime.plan_review (id, plan_id, user_id, commit_sha, base_sha,
    verdict, status) VALUES ($1, $2, $3, $4, $5, $6, 'recorded')`;
/** A body that takes the plan row: plan_load with lock true, a FOR UPDATE on it, or its insert. */
const TAKES_PLAN_ROW = [
  /runtime\.plan_load\([^;]*,\s*true\s*\)/i,
  /FROM\s+runtime\.plan\s+(\w+\s+)?WHERE[^;]*FOR\s+UPDATE/i,
  /INSERT\s+INTO\s+runtime\.plan\s*\(/i,
];
const MAX_WALK = 3;

interface Plan {
  task: string;
  id: string;
}

interface Verified {
  escalate: boolean;
  attempt_limit: number;
}

interface Fn {
  name: string;
  body: string;
}

/** Writes settings of one scope as the user, through the Platform API's function; none: no call. */
async function put(c: pg.Client, scope: 'user' | 'agent', id: string, set: PlanArgs) {
  if (Object.keys(set).length === 0) return;
  await asRole(c, SETTINGS_ROLE, U);
  await c.query(PUT_SQL, [scope, id, JSON.stringify(set)]);
}

/** Creates a plan of a new agent (or of `agent`) and returns it. */
async function create(c: pg.Client, extra: PlanArgs = {}, agent = randomUlid()): Promise<Plan> {
  const task = await seedTask(c, U, agent);
  const res = await callPlan(c, U, 'create', task, createArgs(extra));
  return { task, id: res.plan.id };
}

/** Whether the plan row needs approval. */
async function needs(c: pg.Client, plan: Plan): Promise<unknown> {
  return (await readPlan(c, U, plan.id))['approval_required'];
}

/** Calls plan_task_set on `plan` as its lead. */
function taskSet(c: pg.Client, plan: Plan, args: PlanArgs): Promise<unknown> {
  return callPlan(c, U, 'task_set', plan.task, { plan: plan.id, ...args });
}

/** Records one plan-scope verify of `plan`. */
function verify(c: pg.Client, plan: Plan, passed: boolean): Promise<Verified> {
  const args = { plan: plan.id, scope: 'plan', commit: SHA, checks: [passed ? PASS : FAIL] };
  return callPlan<Verified>(c, U, 'record_checks', plan.task, args);
}

/** A plan of `agent` with t1 started, after the settings `set` of that agent. */
async function startedPlan(c: pg.Client, set: PlanArgs): Promise<Plan> {
  const agent = randomUlid();
  await put(c, 'agent', agent, set);
  const plan = await create(c, { tasks: [taskItem('t1')] }, agent);
  await taskSet(c, plan, { op: 'start', ids: ['t1'] });
  return plan;
}

/** Records `n` failed verifies; returns whether each escalated, and the last attempt_limit. */
async function failTimes(c: pg.Client, plan: Plan, n: number) {
  const escalated: boolean[] = [];
  let limit = 0;
  for (let i = 0; i < n; i += 1) {
    const r = await verify(c, plan, false);
    escalated.push(r.escalate);
    limit = r.attempt_limit;
  }
  return { escalated, limit };
}

/** Every function outside the system schemas, with its body. */
async function functions(c: pg.Client): Promise<Fn[]> {
  const res = await c.query<Fn>(`SELECT n.nspname || '.' || p.proname AS name, p.prosrc AS body
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')`);
  return res.rows;
}

/** Where `body` first takes the plan row, or -1. */
function planRowAt(body: string): number {
  const at = TAKES_PLAN_ROW.map((re) => body.search(re)).filter((i) => i >= 0);
  return at.length ? Math.min(...at) : -1;
}

/**
 * The functions on a path to `callee` (named by `marker` in its callers' bodies) that never take
 * the plan row before reaching it: a caller that does not is walked to its own callers.
 */
function unlocked(all: Fn[], name: string, marker: RegExp, depth: number): string[] {
  const callers = all.filter((f) => f.name !== name && marker.test(f.body));
  if (callers.length === 0 || depth >= MAX_WALK) return [name];
  return callers.flatMap((f) => {
    const lock = planRowAt(f.body);
    if (lock >= 0 && lock < f.body.search(marker)) return [];
    const next = new RegExp(`${f.name.replace('.', '\\.')}\\s*\\(`, 'i');
    return unlocked(all, f.name, next, depth + 1);
  });
}

describe.skipIf(!dbUrl)('plan approval by setting (0210)', () => {
  it('by default needs approval only for a plan with a risk flag', async () => {
    await planTx(async (c) => {
      expect(await needs(c, await create(c))).toBe(false);
      expect(await needs(c, await create(c, RISK))).toBe(true);
    });
  });

  it("under 'always' a plain plan needs approval and starts only once approved", async () => {
    await planTx(async (c) => {
      await put(c, 'user', '', { plan_approval: 'always' });
      const plan = await create(c);
      expect(await needs(c, plan)).toBe(true);
      const start = { fn: 'task_set' as const, taskId: plan.task };
      const args = { plan: plan.id, op: 'start', ids: ['t1'] };
      await expectRefused(c, U, { ...start, args }, 'plan_needs_approval');
      await asOwner(c, U, 'UPDATE runtime.plan SET approved_at = now() WHERE id = $1', [plan.id]);
      await taskSet(c, plan, { op: 'start', ids: ['t1'] });
    });
  });

  it("under 'never' a risky plan needs none, and the agent's value wins over the user's", async () => {
    await planTx(async (c) => {
      await put(c, 'user', '', { plan_approval: 'never' });
      expect(await needs(c, await create(c, RISK))).toBe(false);
      const agent = randomUlid();
      await put(c, 'agent', agent, { plan_approval: 'always' });
      expect(await needs(c, await create(c, {}, agent))).toBe(true);
    });
  });

  it('plan_approval_tasks 2 needs approval for three tasks, not two, and never under never', async () => {
    await planTx(async (c) => {
      await put(c, 'user', '', { plan_approval_tasks: 2 });
      const three = { tasks: [taskItem('t1'), taskItem('t2'), taskItem('t3', { wave: 2 })] };
      expect(await needs(c, await create(c, three))).toBe(true);
      expect(await needs(c, await create(c))).toBe(false);
      const never = randomUlid();
      await put(c, 'agent', never, { plan_approval: 'never' });
      expect(await needs(c, await create(c, three, never))).toBe(false);
    });
  });

  it('counts tasks added later', async () => {
    await planTx(async (c) => {
      await put(c, 'user', '', { plan_approval_tasks: 2 });
      const plan = await create(c);
      expect(await needs(c, plan)).toBe(false);
      const add = { plan: plan.id, add_tasks: [taskItem('t3', { wave: 2 })] };
      await callPlan(c, U, 'update', plan.task, add);
      expect(await needs(c, plan)).toBe(true);
    });
  });

  it("reads a non-string stored value as 'risky'", async () => {
    await planTx(async (c) => {
      await put(c, 'user', '', { plan_approval: true });
      expect(await needs(c, await create(c))).toBe(false);
      expect(await needs(c, await create(c, RISK))).toBe(true);
    });
  });

  it("keeps a waiting plan waiting after the mode becomes 'never'", async () => {
    await planTx(async (c) => {
      const waiting = await create(c, RISK);
      expect(await needs(c, waiting)).toBe(true);
      await put(c, 'user', '', { plan_approval: 'never' });
      const more = { plan: waiting.id, risk: { changes_stored_format: true } };
      await callPlan(c, U, 'update', waiting.task, more);
      const row = await readPlan(c, U, waiting.id);
      expect(row).toMatchObject({ approval_required: true, approved_at: null });
      expect(await needs(c, await create(c, RISK))).toBe(false);
    });
  });

  it('every function that inserts a plan task holds the plan row first', async () => {
    await planTx(async (c) => {
      const all = await functions(c);
      const insert = /INSERT\s+INTO\s+runtime\.plan_task\s*\(/i;
      const inserters = all.filter((f) => f.name.startsWith('runtime.') && insert.test(f.body));
      expect(inserters.length).toBeGreaterThan(0);
      const bad = inserters.flatMap((f) => {
        const lock = planRowAt(f.body);
        if (lock >= 0 && lock < f.body.search(insert)) return [];
        return unlocked(all, f.name, new RegExp(`${f.name.replace('.', '\\.')}\\s*\\(`, 'i'), 1);
      });
      expect(bad).toEqual([]);
    });
  });
});

describe.skipIf(!dbUrl)('verify attempts by setting (0210)', () => {
  it('escalates the first failed verify with verify_attempts 1', async () => {
    await planTx(async (c) => {
      const plan = await startedPlan(c, { verify_attempts: 1 });
      expect(await failTimes(c, plan, 1)).toEqual({ escalated: [true], limit: 1 });
    });
  });

  it('escalates the third by default and for a stored 0 or a stored string', async () => {
    await planTx(async (c) => {
      for (const set of [{}, { verify_attempts: 0 }, { verify_attempts: 'x' }]) {
        const plan = await startedPlan(c, set);
        expect(await failTimes(c, plan, 3)).toEqual({ escalated: [false, false, true], limit: 3 });
      }
    });
  });
});

describe.skipIf(!dbUrl)('review per wave by setting (0210)', () => {
  /** A plan of a new agent with t1 (wave 1) verified on SHA and t2 (wave 2) open. */
  async function waveOneDone(c: pg.Client, set: PlanArgs): Promise<Plan> {
    const agent = randomUlid();
    await put(c, 'agent', agent, set);
    const plan = await create(c, {}, agent);
    await taskSet(c, plan, { op: 'start', ids: ['t1'] });
    const args = { plan: plan.id, scope: 'wave', wave: 1, commit: SHA, checks: [PASS] };
    await callPlan(c, U, 'record_checks', plan.task, args);
    return plan;
  }

  /** Records a review of `plan` on `sha` with `verdict`. */
  async function review(c: pg.Client, plan: Plan, sha: string, verdict: string): Promise<void> {
    await asOwner(c, U, REVIEW_SQL, [randomUlid(), plan.id, U, sha, BASE_SHA, verdict]);
  }

  it("under 'per_wave' starts wave 2 only after a passed review of wave 1's commit", async () => {
    await planTx(async (c) => {
      const plan = await waveOneDone(c, { review_mode: 'per_wave' });
      const call = { fn: 'task_set' as const, taskId: plan.task };
      const args = { plan: plan.id, op: 'start', ids: ['t2'] };
      await expectRefused(c, U, { ...call, args }, 'plan_wave_unreviewed');
      await review(c, plan, OTHER_SHA, 'pass');
      await review(c, plan, SHA, 'changes_requested');
      await expectRefused(c, U, { ...call, args }, 'plan_wave_unreviewed');
      await review(c, plan, SHA, 'pass');
      await taskSet(c, plan, { op: 'start', ids: ['t2'] });
    });
  });

  it('by default asks for no review before wave 2', async () => {
    await planTx(async (c) => {
      const plan = await waveOneDone(c, {});
      await taskSet(c, plan, { op: 'start', ids: ['t2'] });
    });
  });
});
