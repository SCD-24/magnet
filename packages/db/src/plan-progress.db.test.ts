import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  dbUrl,
  expectDenied,
  fixture,
  PG_INSUFFICIENT_PRIVILEGE,
  randomUlid,
} from './__fixtures__/db.js';
import {
  asOwner,
  asRole,
  callPlan,
  createArgs,
  expectRefused,
  expectShowRefused,
  PLAN_ROLE,
  type PlanArgs,
  type PlanFn,
  type PlanSummary,
  readPlan,
  readPlanTasks,
  seedSubAgent,
  seedTask,
  setTaskStatus,
  taskItem,
  planTx,
} from './__fixtures__/plan.js';

const U = fixture('KA');
const AGENT = fixture('KB');
const SHA = 'a'.repeat(40);
const MAX_CHECKS = 50;
const MAX_MAP = 65536;
const URL_OVER_MAX = 501;
const ESCALATE_AT = 3;
const PR_URL = 'https://git.example.org/team/app/pull/7';
const PR_NUMBER = 7;
const KEY = 'git.example.org/team/app';
const PASS = { command: 'pnpm test', exit_code: 0, summary: 'All green.' };
const FAIL = { command: 'pnpm lint', exit_code: 2 };
const REVIEW_SQL = `INSERT INTO runtime.plan_review (id, plan_id, user_id, commit_sha, base_sha)
  VALUES ($1, $2, $3, $4, $5)`;
const BLOCKING = { severity: 'blocking', status: 'open', ack: false };
const FINDING_SQL = `INSERT INTO runtime.plan_finding (id, plan_id, user_id, review_id, severity,
    text, status, ack_required) VALUES ($1, $2, $3, $4, $5, 'Finding.', $6, $7)`;

interface Plan {
  task: string;
  id: string;
}

interface Verified {
  passed: boolean;
  done: string[];
  attempts: Record<string, number>;
  escalate: boolean;
  plan: PlanSummary;
}

interface Shipped {
  plan: PlanSummary;
  mode: string;
}

interface MapRead {
  map: string | null;
  updated_at?: string;
  tainted: boolean;
}

/** Creates a plan from a fresh task of AGENT. */
async function start(c: pg.Client, extra: PlanArgs = {}): Promise<Plan> {
  const task = await seedTask(c, U, AGENT);
  const res = await callPlan(c, U, 'create', task, createArgs(extra));
  return { task, id: res.plan.id };
}

/** Records `checks` for `plan` from the runtime task `task`. */
function verify(c: pg.Client, task: string, plan: Plan, args: PlanArgs): Promise<Verified> {
  const full = { plan: plan.id, scope: 'plan', commit: SHA, checks: [PASS], ...args };
  return callPlan<Verified>(c, U, 'record_checks', task, full);
}

/** Expects `fn` on `plan`, called as the runtime task `task`, to be refused with `code`. */
function refused(
  c: pg.Client,
  call: { fn: PlanFn; task: string; plan: Plan },
  args: PlanArgs,
  code: string,
): Promise<void> {
  const full = { fn: call.fn, taskId: call.task, args: { plan: call.plan.id, ...args } };
  return expectRefused(c, U, full, code);
}

/** `task id -> status` of the plan's task rows. */
async function statuses(c: pg.Client, plan: Plan): Promise<Record<string, unknown>> {
  const rows = await readPlanTasks(c, U, plan.id);
  return Object.fromEntries(rows.map((row) => [row['id'], row['status']]));
}

/** The check rows of the plan. */
function checkRows(c: pg.Client, plan: Plan): Promise<Record<string, unknown>[]> {
  const sql = `SELECT scope, wave, commit_sha, command, exit_code, summary, source, tainted
    FROM runtime.plan_check WHERE plan_id = $1 ORDER BY command, wave`;
  return asOwner(c, U, sql, [plan.id]);
}

/** Inserts a review with one finding as the table owner; returns the finding id. */
async function seedFinding(
  c: pg.Client,
  plan: Plan,
  finding: { severity: string; status: string; ack: boolean },
): Promise<string> {
  const review = randomUlid();
  const id = randomUlid();
  await asOwner(c, U, REVIEW_SQL, [review, plan.id, U, SHA, 'b'.repeat(SHA.length)]);
  const values = [id, plan.id, U, review, finding.severity, finding.status, finding.ack];
  await asOwner(c, U, FINDING_SQL, values);
  return id;
}

/** A plan with one done task, ready for the ship gates. */
async function finished(c: pg.Client, extra: PlanArgs = {}): Promise<Plan> {
  const plan = await start(c, { tasks: [taskItem('t1')], ...extra });
  await setTaskStatus(c, U, plan.id, 't1', 'done');
  return plan;
}

describe.skipIf(!dbUrl)('plan functions: record_checks, ship and map (0181, integration)', () => {
  it('marks the started tasks of a passing wave done and leaves other waves', async () => {
    await planTx(async (c) => {
      const tasks = [taskItem('t1'), taskItem('t2'), taskItem('t3', { wave: 2 })];
      const plan = await start(c, { tasks });
      await setTaskStatus(c, U, plan.id, 't1', 'started');
      await setTaskStatus(c, U, plan.id, 't3', 'started');
      const wave = await verify(c, plan.task, plan, { scope: 'wave', wave: 1 });
      expect(wave).toMatchObject({ passed: true, done: ['t1'], attempts: { t1: 0 } });
      expect(wave.escalate).toBe(false);
      expect(wave.plan.tasks.map((task) => task.status)).toEqual(['done', 'open', 'started']);
      expect(await statuses(c, plan)).toEqual({ t1: 'done', t2: 'open', t3: 'started' });

      const whole = await verify(c, plan.task, plan, { checks: [PASS, { ...FAIL, exit_code: 0 }] });
      expect(whole).toMatchObject({ passed: true, done: ['t3'] });
      expect(await statuses(c, plan)).toEqual({ t1: 'done', t2: 'open', t3: 'done' });
      const self = { commit_sha: SHA, source: 'self', tainted: false, exit_code: 0 };
      expect(await checkRows(c, plan)).toEqual([
        { ...self, scope: 'plan', wave: null, command: FAIL.command, summary: '' },
        { ...self, scope: 'wave', wave: 1, command: PASS.command, summary: PASS.summary },
        { ...self, scope: 'plan', wave: null, command: PASS.command, summary: PASS.summary },
      ]);
    });
  });

  it('adds a failed attempt per started task and escalates on the third, not on a block', async () => {
    await planTx(async (c) => {
      const plan = await start(c, { tasks: [taskItem('t1'), taskItem('t2'), taskItem('t3')] });
      const set = (args: PlanArgs): Promise<unknown> =>
        callPlan(c, U, 'task_set', plan.task, { plan: plan.id, ...args });
      await set({ op: 'start', ids: ['t1', 't2'] });
      await set({ op: 'block', ids: ['t2'], reason: 'No access.' });
      await set({ op: 'start', ids: ['t2'] });
      for (let n = 1; n < ESCALATE_AT; n += 1) {
        const failed = await verify(c, plan.task, plan, { checks: [PASS, FAIL] });
        expect(failed).toMatchObject({ passed: false, done: [], attempts: { t1: n, t2: n } });
        expect(failed.escalate).toBe(false);
      }
      expect(await statuses(c, plan)).toEqual({ t1: 'started', t2: 'started', t3: 'open' });
      const third = await verify(c, plan.task, plan, { scope: 'wave', wave: 1, checks: [FAIL] });
      expect(third).toMatchObject({ passed: false, done: [], escalate: true });
      expect(third.attempts).toEqual({ t1: ESCALATE_AT, t2: ESCALATE_AT });
      expect(third.plan.tasks.map((task) => [task.status, task.attempts])).toEqual([
        ['started', ESCALATE_AT],
        ['started', ESCALATE_AT],
        ['open', 0],
      ]);
      const sql = `SELECT task_id, cause, detail, tainted FROM runtime.plan_attempt
        WHERE plan_id = $1 AND task_id = 't2' ORDER BY n`;
      const failedRow = { task_id: 't2', cause: 'verify_failed', detail: null, tainted: false };
      expect(await asOwner(c, U, sql, [plan.id])).toEqual([
        { task_id: 't2', cause: 'blocked', detail: 'No access.', tainted: false },
        ...Array.from({ length: ESCALATE_AT }, () => failedRow),
      ]);
    });
  });

  it('refuses bad arguments, more than 50 checks, a sub-agent and a plan that is not open', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const lead = { fn: 'record_checks' as const, task: plan.task, plan };
      const base = { scope: 'plan', commit: SHA, checks: [PASS] };
      const many = Array.from({ length: MAX_CHECKS + 1 }, () => PASS);
      await refused(c, lead, { ...base, checks: many }, 'plan_cap');
      const invalid: PlanArgs[] = [
        { ...base, checks: [] },
        { ...base, checks: [{ command: 'c' }] },
        { ...base, checks: [{ ...PASS, exit_code: '0' }] },
        { ...base, checks: [{ ...PASS, output: 'x' }] },
        { ...base, commit: 'abc' },
        { ...base, scope: 'task' },
        { ...base, scope: 'wave' },
        { ...base, scope: 'wave', wave: 9 },
        { commit: SHA, checks: [PASS] },
      ];
      for (const args of invalid) await refused(c, lead, args, 'plan_invalid');
      await verify(c, plan.task, plan, { checks: many.slice(1) });
      const sub = await seedSubAgent(c, U, AGENT, { planId: plan.id, planTaskId: 't1' });
      for (const fn of ['record_checks', 'ship'] as const) {
        await refused(c, { fn, task: sub, plan }, base, 'plan_lead_only');
      }
      await asOwner(c, U, "UPDATE runtime.plan SET status = 'paused' WHERE id = $1", [plan.id]);
      await refused(c, lead, base, 'plan_not_open');
      await refused(c, { ...lead, fn: 'ship' }, {}, 'plan_not_open');
      expect(await checkRows(c, plan)).toHaveLength(MAX_CHECKS);
    });
  });

  it('ships only past the task, finding and approval gates, then stores an https PR', async () => {
    await planTx(async (c) => {
      const plan = await start(c, { tasks: [taskItem('t1')], risk: { deletes_data: true } });
      const lead = { fn: 'ship' as const, task: plan.task, plan };
      await refused(c, lead, { has_pr_tool: true }, 'plan_not_ready');
      await setTaskStatus(c, U, plan.id, 't1', 'done');
      const blocking = await seedFinding(c, plan, BLOCKING);
      await refused(c, lead, {}, 'plan_finding_open');
      const resolve = "UPDATE runtime.plan_finding SET status = 'resolved' WHERE id = $1";
      await asOwner(c, U, resolve, [blocking]);
      const ack = await seedFinding(c, plan, { severity: 'major', status: 'resolved', ack: true });
      await refused(c, lead, {}, 'plan_finding_open');
      await asOwner(c, U, 'UPDATE runtime.plan_finding SET acked_at = now() WHERE id = $1', [ack]);
      await refused(c, lead, {}, 'plan_needs_approval');
      await asOwner(c, U, 'UPDATE runtime.plan SET approved_at = now() WHERE id = $1', [plan.id]);

      const ask = { plan: plan.id, has_pr_tool: true };
      const ready = await callPlan<Shipped>(c, U, 'ship', plan.task, ask);
      expect(ready).toMatchObject({ mode: 'pr', plan: { id: plan.id, status: 'ready_to_ship' } });
      await refused(c, lead, { has_pr_tool: true }, 'plan_not_open');
      const bad: PlanArgs[] = [
        {},
        { pushed_sha: SHA },
        { pr_url: 'http://example.org/pr/1' },
        { pr_url: 'javascript:alert(1)' },
        { pr_url: 'https://example.org/a b' },
        { pr_url: `https://example.org/${'a'.repeat(URL_OVER_MAX)}` },
        { pr_url: PR_URL, pr_number: 0 },
        { pr_url: PR_URL, pushed_sha: 'abc' },
      ];
      for (const result of [...bad, null, 'x']) await refused(c, lead, { result }, 'plan_invalid');
      expect(await readPlan(c, U, plan.id)).toMatchObject({
        status: 'ready_to_ship',
        pr_url: null,
      });
      const result = { pr_url: PR_URL, pr_number: PR_NUMBER };
      const shipped = await callPlan<Shipped>(c, U, 'ship', plan.task, { plan: plan.id, result });
      expect(shipped).toMatchObject({ mode: 'pr', plan: { status: 'shipped' } });
      expect(await readPlan(c, U, plan.id)).toMatchObject({ status: 'shipped', ...result });
      await refused(c, lead, { result }, 'plan_not_open');
    });
  });

  it('picks push-only without a PR tool and local for a local key, and needs their result', async () => {
    await planTx(async (c) => {
      const empty = await start(c, { tasks: [], repo_key: `${KEY}-empty` });
      await refused(c, { fn: 'ship', task: empty.task, plan: empty }, {}, 'plan_not_ready');
      const push = await finished(c);
      const lead = { fn: 'ship' as const, task: push.task, plan: push };
      const ready = await callPlan<Shipped>(c, U, 'ship', push.task, { plan: push.id });
      expect(ready.mode).toBe('push-only');
      await refused(c, lead, { result: {} }, 'plan_invalid');
      await refused(c, lead, { result: { pr_url: PR_URL } }, 'plan_invalid');
      await callPlan(c, U, 'ship', push.task, { plan: push.id, result: { pushed_sha: SHA } });
      expect(await readPlan(c, U, push.id)).toMatchObject({ status: 'shipped', pushed_sha: SHA });

      const local = await finished(c, { repo_key: `local:${AGENT}:~/work/app` });
      const args = { plan: local.id, has_pr_tool: true };
      expect((await callPlan<Shipped>(c, U, 'ship', local.task, args)).mode).toBe('local');
      const report = { plan: local.id, result: {} };
      const done = await callPlan<Shipped>(c, U, 'ship', local.task, report);
      expect(done).toMatchObject({ mode: 'local', plan: { status: 'shipped' } });
    });
  });

  it('marks the check rows and the plan row a task with inherited taint writes', async () => {
    await planTx(async (c) => {
      const web = await seedTask(c, U, AGENT, ['web']);
      const first = await finished(c);
      await verify(c, first.task, first, {});
      await verify(c, web, first, { checks: [FAIL] });
      expect((await checkRows(c, first)).map((row) => row['tainted'])).toEqual([true, false]);
      expect(await readPlan(c, U, first.id)).toMatchObject({ tainted: false });
      await callPlan(c, U, 'ship', web, { plan: first.id });
      expect(await readPlan(c, U, first.id)).toMatchObject({ tainted: true });
      const second = await finished(c, { repo_key: `${KEY}-second` });
      await callPlan(c, U, 'ship', second.task, { plan: second.id });
      expect(await readPlan(c, U, second.id)).toMatchObject({ tainted: false });
      const result = { pushed_sha: SHA };
      await callPlan(c, U, 'ship', second.task, { plan: second.id, result }, true);
      expect(await readPlan(c, U, second.id)).toMatchObject({ status: 'shipped', tainted: true });
    });
  });

  it('round-trips the map of a repo key and stores the taint of the last write', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const map = (task: string, args: PlanArgs): Promise<MapRead> =>
        callPlan<MapRead>(c, U, 'map', task, args);
      const none = { map: null, tainted: false };
      expect(await map(plan.task, { op: 'read', repo_key: KEY })).toEqual(none);
      const written = await map(plan.task, { op: 'write', repo_key: KEY, map: 'src: the code.' });
      expect(Object.keys(written)).toEqual(['updated_at']);
      const read = { map: 'src: the code.', updated_at: written.updated_at, tainted: false };
      expect(await map(plan.task, { op: 'read', repo_key: KEY })).toEqual(read);
      expect(await map(plan.task, { op: 'read', plan: plan.id })).toEqual(read);

      const web = await seedTask(c, U, AGENT, ['web']);
      await map(web, { op: 'write', plan: plan.id, map: 'From the page.' });
      const fromWeb = await map(plan.task, { op: 'read', plan: plan.id });
      expect(fromWeb).toMatchObject({ map: 'From the page.', tainted: true });
      await map(plan.task, { op: 'write', plan: plan.id, map: 'm'.repeat(MAX_MAP) });
      expect((await map(plan.task, { op: 'read', repo_key: KEY })).tainted).toBe(false);

      const lead = { fn: 'map' as const, task: plan.task, plan };
      await refused(c, lead, { op: 'write', map: 'm'.repeat(MAX_MAP + 1) }, 'plan_cap');
      const invalid: PlanArgs[] = [
        { op: 'write', map: '' },
        { op: 'write' },
        { op: 'drop' },
        {},
        { op: 'read', repo_key: KEY },
      ];
      for (const args of invalid) await refused(c, lead, args, 'plan_invalid');
      const bare = { fn: 'map' as const, taskId: plan.task, args: { op: 'read' } };
      await expectRefused(c, U, bare, 'plan_invalid');
      const both = { taskId: plan.task, args: { plan: plan.id, repo_key: KEY } };
      await expectShowRefused(c, U, both, 'plan_invalid');
    });
  });

  it('lets a sub-agent only read the map of its own plan, and a reviewer none', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const other = await start(c, { repo_key: `${KEY}-other` });
      await callPlan(c, U, 'map', plan.task, { op: 'write', plan: plan.id, map: 'The map.' });
      const sub = await seedSubAgent(c, U, AGENT, { planId: plan.id, planTaskId: 't1' });
      const own = { fn: 'map' as const, task: sub, plan };
      await refused(c, own, { op: 'write', map: 'Mine now.' }, 'plan_map_read_only');
      const read = await callPlan<MapRead>(c, U, 'map', sub, { op: 'read', plan: plan.id });
      expect(read).toMatchObject({ map: 'The map.', tainted: false });
      await refused(c, { ...own, plan: other }, { op: 'read' }, 'plan_not_yours');
      await refused(c, own, { op: 'read', repo_key: KEY }, 'plan_invalid');

      const unlinked = await seedSubAgent(c, U, AGENT);
      const link = { planId: plan.id, planTaskId: 't1', reviewId: fixture('KR') };
      const reviewer = await seedSubAgent(c, U, AGENT, link);
      const calls: [string, PlanArgs, string][] = [
        [sub, { op: 'read', repo_key: KEY }, 'plan_not_yours'],
        [sub, { op: 'write', repo_key: KEY, map: 'm' }, 'plan_not_yours'],
        [sub, { op: 'read' }, 'plan_not_yours'],
        [unlinked, { op: 'read', repo_key: KEY }, 'plan_not_linked'],
        [unlinked, { op: 'read', plan: plan.id }, 'plan_not_linked'],
        [reviewer, { op: 'read', plan: plan.id }, 'plan_lead_only'],
        [reviewer, { op: 'read', repo_key: KEY }, 'plan_lead_only'],
        [reviewer, { op: 'write', plan: plan.id, map: 'm' }, 'plan_lead_only'],
      ];
      for (const [taskId, args, code] of calls) {
        await expectRefused(c, U, { fn: 'map', taskId, args }, code);
      }
      const sql = 'SELECT map FROM runtime.repo_map WHERE agent_id = $1';
      expect(await asOwner(c, U, sql, [AGENT])).toEqual([{ map: 'The map.' }]);
    });
  });

  it('closes the helpers to the worker and the functions to every other role', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      await asRole(c, PLAN_ROLE, U);
      const helperCalls: [string, unknown[]][] = [
        ['SELECT runtime.plan_named(NULL, $1::jsonb)', [JSON.stringify({ plan: plan.id })]],
        ['SELECT runtime.plan_show_list(NULL)', []],
        ['SELECT runtime.plan_show_brief(NULL, NULL, $1::jsonb)', ['[]']],
        ['SELECT runtime.plan_ship_result(NULL, $1::jsonb, false)', ['{}']],
      ];
      for (const [sql, params] of helperCalls) {
        await expectDenied(c, sql, params, PG_INSUFFICIENT_PRIVILEGE);
      }
      const args = [plan.task, JSON.stringify({ plan: plan.id, op: 'read' })];
      for (const role of ['runtime_service', 'agent_worker_skills']) {
        await asRole(c, role, U);
        for (const fn of ['record_checks', 'ship', 'map']) {
          const sql = `SELECT runtime.plan_${fn}($1, $2::jsonb, false)`;
          await expectDenied(c, sql, args, PG_INSUFFICIENT_PRIVILEGE);
        }
        const show = 'SELECT runtime.plan_show($1, $2::jsonb)';
        await expectDenied(c, show, args, PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });
});
