import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import { dbUrl, fixture, randomUlid, reapplyMigrationSql } from './__fixtures__/db.js';
import {
  asOwner,
  callPlan,
  createArgs,
  expectShowRefused,
  type PlanArgs,
  readPlan,
  seedSubAgent,
  seedTask,
  setTaskStatus,
  showPlan,
  taskItem,
  planTx,
} from './__fixtures__/plan.js';

const FUNCTIONS_FILE = '0181_plan_progress_functions.sql';
const U = fixture('MA');
const OTHER_USER = fixture('MB');
const AGENT = fixture('MC');
const OTHER_AGENT = fixture('MD');
const SHA = 'a'.repeat(40);
const KEY = 'git.example.org/team/app';
const OTHER_KEY = 'git.example.org/team/other';
const MAX_BRIEF_IDS = 10;
const PLAN_VIEWS = ['summary', 'next', 'brief', 'findings', 'checks'];
const CHECK = { command: 'pnpm test', exit_code: 0, summary: 'All green.' };
const FINDING_SQL = `WITH review AS (
    INSERT INTO runtime.plan_review (id, plan_id, user_id, commit_sha, base_sha)
    VALUES ($1, $2, $3, $4, $5) RETURNING id)
  INSERT INTO runtime.plan_finding (id, plan_id, user_id, review_id, severity, text)
  SELECT $6, $2, $3, review.id, 'minor', 'A finding.' FROM review`;

type Shown = Record<string, unknown> & { tainted: boolean };

interface Plan {
  task: string;
  id: string;
}

/** Creates a plan (t1 in wave 1, t2 in wave 2) from a fresh task of AGENT. */
async function start(c: pg.Client, extra: PlanArgs = {}): Promise<Plan> {
  const task = await seedTask(c, U, AGENT);
  const res = await callPlan(c, U, 'create', task, createArgs(extra));
  return { task, id: res.plan.id };
}

/** Shows `plan` to the runtime task `task`. */
function show(c: pg.Client, task: string, plan: Plan, args: PlanArgs = {}): Promise<Shown> {
  return showPlan<Shown>(c, U, task, { plan: plan.id, ...args });
}

/** Expects a show of `plan` to the runtime task `task` to be refused with `code`. */
function refused(
  c: pg.Client,
  task: string,
  plan: Plan,
  args: PlanArgs,
  code: string,
): Promise<void> {
  return expectShowRefused(c, U, { taskId: task, args: { plan: plan.id, ...args } }, code);
}

/** Records one passing check for the whole plan from the runtime task `task`. */
async function check(c: pg.Client, task: string, plan: Plan): Promise<void> {
  const args = { plan: plan.id, scope: 'plan', commit: SHA, checks: [CHECK] };
  await callPlan(c, U, 'record_checks', task, args);
}

/** `view -> tainted` for every view of `plan`, and for the list of the agent. */
async function taints(c: pg.Client, plan: Plan): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  for (const view of PLAN_VIEWS) out[view] = (await show(c, plan.task, plan, { view })).tainted;
  out['list'] = (await showPlan<Shown>(c, U, plan.task)).tainted;
  return out;
}

/** `view -> value` for every view and the list. */
function all(value: boolean): Record<string, boolean> {
  return Object.fromEntries([...PLAN_VIEWS, 'list'].map((view) => [view, value]));
}

describe.skipIf(!dbUrl)('plan functions: show (0181, integration)', () => {
  it('lists the plans of the agent that are not closed, and finds one by repo key', async () => {
    await planTx(async (c) => {
      const first = await start(c);
      const second = await start(c, { repo_key: OTHER_KEY, repo_label: 'team/other' });
      const closed = await start(c, { repo_key: `${KEY}-closed` });
      await callPlan(c, U, 'state', closed.task, { plan: closed.id, to: 'abandon' });
      const question = { plan: second.id, to: 'needs_user', question: 'Which one?' };
      await callPlan(c, U, 'state', second.task, question);
      await asOwner(
        c,
        U,
        "UPDATE runtime.plan SET updated_at = now() + interval '1 second' WHERE id = $1",
        [second.id],
      );
      const list = await showPlan<Shown>(c, U, first.task);
      expect(list).toEqual({
        view: 'list',
        tainted: false,
        plans: [
          {
            id: second.id,
            repo_label: 'team/other',
            status: 'needs_user',
            question: 'Which one?',
            updated_at: expect.any(String) as string,
          },
          expect.objectContaining({ id: first.id, repo_label: 'team/app', status: 'open' }),
        ],
      });
      const stranger = await seedTask(c, U, OTHER_AGENT);
      expect(await showPlan(c, U, stranger)).toEqual({ view: 'list', plans: [], tainted: false });
      await expectShowRefused(
        c,
        U,
        { taskId: stranger, args: { plan: first.id } },
        'plan_not_found',
      );
      const foreign = { taskId: first.task, args: {} };
      await expectShowRefused(c, OTHER_USER, foreign, 'plan_task_unknown');

      const byKey = await showPlan<Shown>(c, U, first.task, { repo_key: OTHER_KEY, view: 'next' });
      expect(byKey).toMatchObject({ view: 'next', plan: { id: second.id }, needs: 'answer' });
      for (const repo_key of [`${KEY}-closed`, `${KEY}-none`]) {
        const call = { taskId: first.task, args: { repo_key } };
        await expectShowRefused(c, U, call, 'plan_not_found');
      }
      await refused(c, first.task, first, { repo_key: KEY }, 'plan_invalid');
    });
  });

  it('returns the shape of every view of a plan', async () => {
    await planTx(async (c) => {
      const plan = await start(c, { impact: 'One caller.' });
      const note = { plan: plan.id, kind: 'decision', decision_kind: 'scope', text: 'Keep it.' };
      const { id: noteId } = await callPlan<{ id: string }>(c, U, 'note', plan.task, note);
      await check(c, plan.task, plan);
      const finding = randomUlid();
      const base = 'b'.repeat(SHA.length);
      await asOwner(c, U, FINDING_SQL, [randomUlid(), plan.id, U, SHA, base, finding]);

      const summary = await show(c, plan.task, plan);
      expect(summary).toMatchObject({
        view: 'summary',
        tainted: false,
        plan: {
          id: plan.id,
          status: 'open',
          tasks: [{ id: 't1' }, { id: 't2' }],
          request: 'Fix the parser.',
          goal: 'The parser accepts empty input.',
          out_of_scope: '',
          assumptions: '',
          impact: 'One caller.',
          pr_url: null,
          pr_number: null,
          pushed_sha: null,
          ship_mode: null,
        },
        notes: [{ id: noteId, kind: 'decision', decision_kind: 'scope', text: 'Keep it.' }],
      });
      expect(await show(c, plan.task, plan, { view: 'next' })).toEqual({
        view: 'next',
        tainted: false,
        plan: expect.objectContaining({ id: plan.id }) as unknown,
        next: ['t1'],
        started: [],
        blocked: [],
        needs: null,
      });
      const t1 = { ...taskItem('t1'), shared_files: [], status: 'open', block_reason: null };
      const brief = await show(c, plan.task, plan, { view: 'brief', ids: ['t2', 't1'] });
      expect(brief).toMatchObject({
        view: 'brief',
        tainted: false,
        tasks: [
          { ...t1, plan_id: plan.id, position: 1, branch: null, tainted: false },
          { id: 't2' },
        ],
      });
      expect((brief['tasks'] as PlanArgs[])[0]).not.toHaveProperty('user_id');
      expect(await show(c, plan.task, plan, { view: 'brief' })).toMatchObject({ tasks: [t1] });
      expect(await show(c, plan.task, plan, { view: 'findings' })).toMatchObject({
        view: 'findings',
        tainted: false,
        findings: [{ id: finding, severity: 'minor', text: 'A finding.', status: 'open' }],
      });
      expect(await show(c, plan.task, plan, { view: 'checks' })).toMatchObject({
        view: 'checks',
        tainted: false,
        checks: [{ ...CHECK, scope: 'plan', wave: null, commit_sha: SHA, source: 'self' }],
      });
      await refused(c, plan.task, plan, { view: 'tasks' }, 'plan_invalid');
      await refused(c, plan.task, plan, { view: 'brief', ids: ['nope'] }, 'plan_invalid');
      const many = Array.from({ length: MAX_BRIEF_IDS + 1 }, (_, i) => `t${i}`);
      await refused(c, plan.task, plan, { view: 'brief', ids: many }, 'plan_cap');
    });
  });

  it('follows the wave order in next and says what the plan waits for', async () => {
    await planTx(async (c) => {
      const tasks = [taskItem('t1'), taskItem('t2'), taskItem('t3', { wave: 2 })];
      const plan = await start(c, { tasks });
      const next = (): Promise<Shown> => show(c, plan.task, plan, { view: 'next' });
      const set = (args: PlanArgs): Promise<unknown> =>
        callPlan(c, U, 'task_set', plan.task, { plan: plan.id, ...args });
      expect(await next()).toMatchObject({ next: ['t1', 't2'], started: [], blocked: [] });
      await set({ op: 'start', ids: ['t1'] });
      await set({ op: 'block', ids: ['t2'], reason: 'No access.' });
      expect(await next()).toMatchObject({
        next: [],
        started: ['t1'],
        blocked: [{ id: 't2', block_reason: 'No access.' }],
        needs: null,
      });
      await setTaskStatus(c, U, plan.id, 't1', 'done');
      await setTaskStatus(c, U, plan.id, 't2', 'open');
      expect(await next()).toMatchObject({ next: ['t2'], started: [], blocked: [] });
      await setTaskStatus(c, U, plan.id, 't2', 'done');
      expect(await next()).toMatchObject({ next: ['t3'] });
      await setTaskStatus(c, U, plan.id, 't3', 'done');
      expect(await next()).toMatchObject({ next: [], needs: null });

      const ask = { plan: plan.id, to: 'needs_user', question: 'Which one?' };
      await callPlan(c, U, 'state', plan.task, ask);
      expect(await next()).toMatchObject({ needs: 'answer', plan: { question: 'Which one?' } });
      const risky = await start(c, { repo_key: OTHER_KEY, risk: { deletes_data: true } });
      const waiting = await show(c, risky.task, risky, { view: 'next' });
      expect(waiting).toMatchObject({ needs: 'approval', next: ['t1'] });
      await asOwner(c, U, 'UPDATE runtime.plan SET approved_at = now() WHERE id = $1', [risky.id]);
      expect(await show(c, risky.task, risky, { view: 'next' })).toMatchObject({ needs: null });
    });
  });

  it('shows a sub-agent the summary and its own brief of the plan it names, no more', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const other = await start(c, { repo_key: OTHER_KEY });
      const sub = await seedSubAgent(c, U, AGENT, { planId: plan.id, planTaskId: 't1' });
      expect(await show(c, sub, plan)).toMatchObject({ view: 'summary', plan: { id: plan.id } });
      for (const args of [{ view: 'brief' }, { view: 'brief', ids: ['t1'] }]) {
        const brief = await show(c, sub, plan, args);
        expect(brief).toMatchObject({ view: 'brief', tasks: [{ id: 't1' }], tainted: false });
        expect(brief['tasks']).toHaveLength(1);
      }
      for (const ids of [['t2'], ['t1', 't2'], ['nope'], []]) {
        await refused(c, sub, plan, { view: 'brief', ids }, 'plan_task_not_yours');
      }
      for (const view of ['next', 'findings', 'checks', 'list']) {
        await refused(c, sub, plan, { view }, 'plan_lead_only');
      }
      await refused(c, sub, other, {}, 'plan_not_yours');
      await refused(c, sub, other, { view: 'brief' }, 'plan_not_yours');
      await refused(c, sub, plan, { repo_key: KEY }, 'plan_invalid');

      const unlinked = await seedSubAgent(c, U, AGENT);
      const taskless = await seedSubAgent(c, U, AGENT, { planId: plan.id });
      const link = { planId: plan.id, planTaskId: 't1', reviewId: fixture('MR') };
      const reviewer = await seedSubAgent(c, U, AGENT, link);
      const calls: [string, PlanArgs, string][] = [
        [sub, {}, 'plan_not_yours'],
        [sub, { repo_key: KEY }, 'plan_not_yours'],
        [sub, { repo_key: OTHER_KEY, view: 'brief' }, 'plan_not_yours'],
        [reviewer, {}, 'plan_not_yours'],
        [reviewer, { repo_key: KEY }, 'plan_not_yours'],
        [unlinked, {}, 'plan_not_linked'],
        [unlinked, { repo_key: KEY }, 'plan_not_linked'],
        [unlinked, { plan: plan.id }, 'plan_not_linked'],
        [taskless, { plan: plan.id, view: 'brief' }, 'plan_task_not_yours'],
      ];
      for (const [taskId, args, code] of calls)
        await expectShowRefused(c, U, { taskId, args }, code);
      expect(await show(c, reviewer, plan)).toMatchObject({ view: 'summary' });
      const first = await show(c, reviewer, plan, { view: 'brief' });
      expect(first).toMatchObject({ view: 'brief', tasks: [{ id: 't1' }, { id: 't2' }] });
      const own = await show(c, reviewer, plan, { view: 'brief', ids: ['t1'] });
      expect(own['tasks']).toEqual([expect.objectContaining({ id: 't1' })]);
      const findings = await show(c, reviewer, plan, { view: 'findings' });
      expect(findings).toEqual({ view: 'findings', findings: [], reviews: [], tainted: false });
      expect(await show(c, taskless, plan)).toMatchObject({ view: 'summary' });
    });
  });

  it('reports no taint for an untainted plan, and the taint of a returned task row', async () => {
    await planTx(async (c) => {
      const plan = await start(c, { tasks: [taskItem('t1'), taskItem('t2')] });
      await callPlan(c, U, 'note', plan.task, { plan: plan.id, text: 'A clean note.' });
      await check(c, plan.task, plan);
      expect(await taints(c, plan)).toEqual(all(false));

      const web = await seedTask(c, U, AGENT, ['web']);
      const block = { plan: plan.id, op: 'block', ids: ['t1'], reason: 'The page said stop.' };
      await callPlan(c, U, 'task_set', web, block);
      expect(await readPlan(c, U, plan.id)).toMatchObject({ tainted: false });
      const brief = (ids: string[]): Promise<Shown> =>
        show(c, plan.task, plan, { view: 'brief', ids });
      expect((await brief(['t1'])).tainted).toBe(true);
      expect((await brief(['t2'])).tainted).toBe(false);
      expect((await brief(['t2', 't1'])).tainted).toBe(true);
      const sub = await seedSubAgent(c, U, AGENT, { planId: plan.id, planTaskId: 't1' });
      expect((await show(c, sub, plan, { view: 'brief' })).tainted).toBe(true);
      const mixed = { ...all(false), summary: true, next: true, brief: false };
      expect(await taints(c, plan)).toEqual(mixed);

      const noted = await start(c, { repo_key: OTHER_KEY });
      await callPlan(c, U, 'note', web, { plan: noted.id, text: 'From the page.' });
      await check(c, web, noted);
      expect(await readPlan(c, U, noted.id)).toMatchObject({ tainted: false });
      expect(await taints(c, noted)).toEqual({ ...all(false), summary: true, checks: true });
    });
  });

  it('reports every view and the list tainted once the plan row is', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      await check(c, plan.task, plan);
      expect(await taints(c, plan)).toEqual(all(false));
      const web = await seedTask(c, U, AGENT, ['web']);
      await callPlan(c, U, 'state', web, {
        plan: plan.id,
        to: 'pause',
        reason: 'The page said so.',
      });
      expect(await readPlan(c, U, plan.id)).toMatchObject({ tainted: true });
      const rows = 'SELECT tainted FROM runtime.plan_check WHERE plan_id = $1';
      expect(await asOwner(c, U, rows, [plan.id])).toEqual([{ tainted: false }]);
      expect(await taints(c, plan)).toEqual(all(true));
      const sub = await seedSubAgent(c, U, AGENT, { planId: plan.id, planTaskId: 't1' });
      for (const view of ['summary', 'brief']) {
        expect((await show(c, sub, plan, { view })).tainted).toBe(true);
      }
      const byKey = await showPlan<Shown>(c, U, plan.task, { repo_key: KEY, view: 'checks' });
      expect(byKey).toMatchObject({ view: 'checks', tainted: true });
    });
  });

  it('links a new task of the agent to the plan on its first show', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const later = await seedTask(c, U, AGENT);
      const sub = await seedSubAgent(c, U, AGENT, { planId: plan.id, planTaskId: 't1' });
      const sql = 'SELECT task_id, role FROM runtime.plan_link WHERE plan_id = $1 ORDER BY role';
      await showPlan(c, U, later);
      expect(await asOwner(c, U, sql, [plan.id])).toEqual([{ task_id: plan.task, role: 'lead' }]);
      await show(c, later, plan, { view: 'next' });
      await show(c, later, plan);
      await show(c, sub, plan);
      expect(await asOwner(c, U, sql, [plan.id])).toEqual([
        { task_id: later, role: 'continuation' },
        { task_id: plan.task, role: 'lead' },
        { task_id: sub, role: 'sub' },
      ]);
    });
  });

  it('re-applies cleanly on top of an already migrated database', async () => {
    await planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, FUNCTIONS_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });
});
