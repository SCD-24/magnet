import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { dbUrl, fixture, randomUlid } from './__fixtures__/db.js';
import {
  asOwner,
  callPlan,
  createArgs,
  expectRefused,
  expectShowRefused,
  type PlanArgs,
  planTx,
  readPlan,
  seedSubAgent,
  seedTask,
  showPlan,
  taskItem,
} from './__fixtures__/plan.js';
import {
  BASE_SHA,
  COMMIT_SHA,
  requestReview,
  type ReviewPlan,
  setSubAgentStatus,
  startReview,
} from './__fixtures__/plan-review.js';

const U = fixture('VA');
const AGENT = fixture('VB');
const TASK_COUNT = 11;
const MAX_BRIEF_IDS = 10;
const MAX_REVIEWS_SHOWN = 5;
const OLDER_REVIEWS = 4;
const OTHER_KEY = 'git.example.org/team/other';
const CHECK = { command: 'pnpm test', exit_code: 0 };
const REVIEW_SQL = `INSERT INTO runtime.plan_review (id, plan_id, user_id, commit_sha, base_sha,
    tainted) VALUES ($1, $2, $3, $4, $5, $6)`;
const FINDING_SQL = `INSERT INTO runtime.plan_finding (id, plan_id, user_id, review_id, severity,
    text, tainted) VALUES ($1, $2, $3, $4, 'minor', 'A finding.', $5)`;
const AGE_SQL = `UPDATE runtime.plan_review SET created_at = now() - make_interval(mins => $2)
  WHERE id = $1`;

type Shown = Record<string, unknown> & { tainted: boolean };
type Ids = { id: string }[];

/** Creates a plan of AGENT with a base commit (t1 in wave 1, t2 in wave 2 unless `extra` says). */
async function start(c: pg.Client, extra: PlanArgs = {}): Promise<ReviewPlan> {
  const lead = await seedTask(c, U, AGENT);
  const args = createArgs({ base_sha: BASE_SHA, ...extra });
  const { plan } = await callPlan(c, U, 'create', lead, args);
  return { lead, planId: plan.id };
}

/** Shows `plan` to the runtime task `task`. */
function show(c: pg.Client, task: string, plan: ReviewPlan, args: PlanArgs = {}): Promise<Shown> {
  return showPlan<Shown>(c, U, task, { plan: plan.planId, ...args });
}

/** Expects a show of `plan` to `task` to be refused with `code`. */
function refused(
  c: pg.Client,
  task: string,
  plan: ReviewPlan,
  args: PlanArgs,
  code: string,
): Promise<void> {
  return expectShowRefused(c, U, { taskId: task, args: { plan: plan.planId, ...args } }, code);
}

/** Seeds a review of `plan` with one finding as the table owner; returns the finding id. */
async function seedFinding(
  c: pg.Client,
  plan: ReviewPlan,
  taint: [boolean, boolean],
): Promise<string> {
  const [review, finding] = [randomUlid(), randomUlid()];
  await asOwner(c, U, REVIEW_SQL, [review, plan.planId, U, COMMIT_SHA, BASE_SHA, taint[0]]);
  await asOwner(c, U, FINDING_SQL, [finding, plan.planId, U, review, taint[1]]);
  return finding;
}

describe.skipIf(!dbUrl)('plan functions: what a reviewer reads (0183, integration)', () => {
  it('shows a reviewer the summary, any brief, the findings and the checks of its plan', async () => {
    await planTx(async (c) => {
      const tasks = Array.from({ length: TASK_COUNT }, (_, i) =>
        taskItem(`t${i}`, { wave: i % 2 === 0 ? 2 : 1 }),
      );
      const plan = await start(c, { tasks });
      const other = await start(c, { repo_key: OTHER_KEY });
      const checks = { plan: plan.planId, scope: 'plan', commit: COMMIT_SHA, checks: [CHECK] };
      await callPlan(c, U, 'record_checks', plan.lead, checks);
      const review = await startReview(c, U, AGENT, plan);
      const me = review.childTaskId;

      expect(await show(c, me, plan)).toMatchObject({ view: 'summary', tainted: false });
      const two = await show(c, me, plan, { view: 'brief', ids: ['t2', 't1'] });
      expect((two['tasks'] as Ids).map((t) => t.id)).toEqual(['t1', 't2']);
      const first = await show(c, me, plan, { view: 'brief' });
      const byWave = [1, 3, 5, 7, 9, 0, 2, 4, 6, 8].map((i) => `t${i}`);
      expect(first['tasks'] as Ids).toHaveLength(MAX_BRIEF_IDS);
      expect((first['tasks'] as Ids).map((t) => t.id)).toEqual(byWave);
      expect(await show(c, me, plan, { view: 'findings' })).toEqual({
        view: 'findings',
        tainted: false,
        findings: [],
        reviews: [expect.objectContaining({ id: review.reviewId, status: 'running' })],
      });
      const shownChecks = await show(c, me, plan, { view: 'checks' });
      expect(shownChecks).toMatchObject({ view: 'checks', checks: [{ command: 'pnpm test' }] });

      await refused(c, me, plan, { view: 'next' }, 'plan_lead_only');
      await refused(c, me, other, {}, 'plan_not_yours');
      await refused(c, me, other, { view: 'findings' }, 'plan_not_yours');
      await expectShowRefused(c, U, { taskId: me, args: {} }, 'plan_not_yours');
      const map = { fn: 'map' as const, taskId: me, args: { plan: plan.planId, op: 'read' } };
      await expectRefused(c, U, map, 'plan_lead_only');
    });
  });

  it('still shows an ordinary sub-agent only the summary and its own brief', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const sub = await seedSubAgent(c, U, AGENT, { planId: plan.planId, planTaskId: 't1' });
      expect(await show(c, sub, plan, { view: 'brief' })).toMatchObject({ tasks: [{ id: 't1' }] });
      await refused(c, sub, plan, { view: 'brief', ids: ['t2'] }, 'plan_task_not_yours');
      for (const view of ['findings', 'checks', 'next']) {
        await refused(c, sub, plan, { view }, 'plan_lead_only');
      }
    });
  });

  it('lists the last reviews newest first and a running review of an ended reviewer as failed', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const older: string[] = [];
      for (let i = 0; i < OLDER_REVIEWS; i++) older.push(await requestReview(c, U, plan));
      const recorded = await startReview(c, U, AGENT, plan);
      const verdict = { verdict: 'pass', summary: 'Looks right.' };
      await callPlan(c, U, 'record_review', recorded.childTaskId, verdict);
      const ended = await startReview(c, U, AGENT, plan);
      await setSubAgentStatus(c, U, ended.subAgentId, 'completed');
      const newestFirst = [ended.reviewId, recorded.reviewId, ...older.reverse()];
      for (const [age, id] of newestFirst.entries()) await asOwner(c, U, AGE_SQL, [id, age]);

      const shown = await show(c, plan.lead, plan, { view: 'findings' });
      const reviews = shown['reviews'] as Record<string, unknown>[];
      expect(reviews.map((r) => r['id'])).toEqual(newestFirst.slice(0, MAX_REVIEWS_SHOWN));
      expect(reviews[0]).toMatchObject({ status: 'failed', verdict: null, recorded_at: null });
      expect(reviews[1]).toEqual({
        id: recorded.reviewId,
        commit_sha: COMMIT_SHA,
        base_sha: BASE_SHA,
        status: 'recorded',
        verdict: 'pass',
        summary: 'Looks right.',
        recorded_at: expect.any(String) as string,
      });
      expect(reviews.slice(2).every((r) => r['status'] === 'failed')).toBe(true);
    });
  });

  it('reports the findings view tainted by a finding or a review, not by an untainted plan', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const finding = await seedFinding(c, plan, [false, true]);
      expect(await readPlan(c, U, plan.planId)).toMatchObject({ tainted: false });
      const shown = await show(c, plan.lead, plan, { view: 'findings' });
      expect(shown).toMatchObject({ tainted: true, reviews: [{ status: 'requested' }] });
      expect(shown['findings']).toEqual([
        expect.objectContaining({ id: finding, status: 'open', acked: false, ack_required: false }),
      ]);
      expect((await show(c, plan.lead, plan)).tainted).toBe(false);

      const other = await start(c, { repo_key: OTHER_KEY });
      await seedFinding(c, other, [true, false]);
      expect((await show(c, other.lead, other, { view: 'findings' })).tainted).toBe(true);
    });
  });
});
