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
  PLAN_REFUSAL_STATE,
  PLAN_ROLE,
  planTx,
  seedSubAgent,
  seedTask,
} from './__fixtures__/plan.js';
import {
  asRuntime,
  BASE_SHA,
  COMMIT_SHA,
  readReview,
  requestReview,
  RUNTIME_ROLE,
  seedReviewer,
  seedReviewPlan,
  startReview,
} from './__fixtures__/plan-review.js';

const U = fixture('SA');
const OTHER = fixture('SB');
const AGENT = fixture('SC');
const OTHER_AGENT = fixture('SD');
const STARTED_SQL = 'SELECT runtime.plan_review_started($1)';
const REFUSED_SQL = 'SELECT runtime.plan_review_refused($1, $2) AS changed';
const ENDED_SQL = 'SELECT runtime.plan_review_ended($1) AS changed';
const RECORD = { verdict: 'pass', summary: 'Looks right.', findings: [] };

/** Expects plan_review_started for `childTaskId` under `user` to refuse with `code`. */
async function expectStartRefused(c: pg.Client, user: string, childTaskId: string): Promise<void> {
  await c.query('SAVEPOINT started_refused');
  await expect(asRuntime(c, user, STARTED_SQL, [childTaskId])).rejects.toMatchObject({
    code: PLAN_REFUSAL_STATE,
    message: 'plan_review_state',
  });
  await c.query('ROLLBACK TO started_refused');
}

/** plan_review_refused as runtime_service under `user`. */
async function refused(
  c: pg.Client,
  user: string,
  parent: string,
  review: string,
): Promise<boolean> {
  const rows = await asRuntime<{ changed: boolean }>(c, user, REFUSED_SQL, [parent, review]);
  return rows[0]!.changed;
}

/** plan_review_ended as runtime_service under `user`. */
async function ended(c: pg.Client, user: string, childTaskId: string): Promise<boolean> {
  const rows = await asRuntime<{ changed: boolean }>(c, user, ENDED_SQL, [childTaskId]);
  return rows[0]!.changed;
}

describe.skipIf(!dbUrl)('plan review marks of the runtime (0182, integration)', () => {
  it('starts a requested review under its reviewer once', async () => {
    await planTx(async (c) => {
      const plan = await seedReviewPlan(c, U, AGENT);
      const reviewId = await requestReview(c, U, plan);
      const reviewer = await seedReviewer(c, U, AGENT, { planId: plan.planId, reviewId });
      await asRuntime(c, U, STARTED_SQL, [reviewer.childTaskId]);
      expect(await readReview(c, U, reviewId)).toMatchObject({
        status: 'running',
        sub_agent_id: reviewer.subAgentId,
      });
      await expectStartRefused(c, U, reviewer.childTaskId);
      await expectStartRefused(c, U, plan.lead);
      const sub = await seedSubAgent(c, U, AGENT, { planId: plan.planId, planTaskId: 't1' });
      await expectStartRefused(c, U, sub);
    });
  });

  it("fails only a requested review of the parent task's agent on refusal", async () => {
    await planTx(async (c) => {
      const plan = await seedReviewPlan(c, U, AGENT);
      const reviewId = await requestReview(c, U, plan);
      const stranger = await seedTask(c, U, OTHER_AGENT);
      expect(await refused(c, U, stranger, reviewId)).toBe(false);
      expect(await refused(c, U, plan.lead, randomUlid())).toBe(false);
      expect(await readReview(c, U, reviewId)).toMatchObject({ status: 'requested' });
      expect(await refused(c, U, plan.lead, reviewId)).toBe(true);
      expect(await readReview(c, U, reviewId)).toMatchObject({ status: 'failed' });
      const running = await startReview(c, U, AGENT, plan);
      expect(await refused(c, U, plan.lead, running.reviewId)).toBe(false);
      expect(await readReview(c, U, running.reviewId)).toMatchObject({ status: 'running' });
    });
  });

  it('fails a running review when its reviewer ends, and nothing else', async () => {
    await planTx(async (c) => {
      const plan = await seedReviewPlan(c, U, AGENT);
      const running = await startReview(c, U, AGENT, plan);
      expect(await ended(c, U, plan.lead)).toBe(false);
      expect(await ended(c, U, running.childTaskId)).toBe(true);
      expect(await readReview(c, U, running.reviewId)).toMatchObject({ status: 'failed' });
      expect(await ended(c, U, running.childTaskId)).toBe(false);
      const recorded = await startReview(c, U, AGENT, plan);
      await callPlan(c, U, 'record_review', recorded.childTaskId, RECORD);
      expect(await ended(c, U, recorded.childTaskId)).toBe(false);
      expect(await readReview(c, U, recorded.reviewId)).toMatchObject({ status: 'recorded' });
    });
  });

  it('reaches no review of another tenant', async () => {
    await planTx(async (c) => {
      const plan = await seedReviewPlan(c, U, AGENT);
      const reviewId = await requestReview(c, U, plan);
      const reviewer = await seedReviewer(c, U, AGENT, { planId: plan.planId, reviewId });
      await expectStartRefused(c, OTHER, reviewer.childTaskId);
      expect(await refused(c, OTHER, plan.lead, reviewId)).toBe(false);
      await asRuntime(c, U, STARTED_SQL, [reviewer.childTaskId]);
      expect(await ended(c, OTHER, reviewer.childTaskId)).toBe(false);
      expect(await readReview(c, U, reviewId)).toMatchObject({ status: 'running' });
      expect(await asRuntime(c, OTHER, 'SELECT id FROM runtime.plan_review')).toEqual([]);
    });
  });

  it('grants each function to its own role only', async () => {
    await planTx(async (c) => {
      const plan = await seedReviewPlan(c, U, AGENT);
      await asRole(c, PLAN_ROLE, U);
      await expectDenied(c, STARTED_SQL, [plan.lead], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(c, REFUSED_SQL, [plan.lead, randomUlid()], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(c, ENDED_SQL, [plan.lead], PG_INSUFFICIENT_PRIVILEGE);
      await asRole(c, RUNTIME_ROLE, U);
      for (const fn of ['request_review', 'record_review']) {
        const sql = `SELECT runtime.plan_${fn}($1, '{}'::jsonb, false)`;
        await expectDenied(c, sql, [plan.lead], PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });

  it('lets runtime_service read plan_review and never write it', async () => {
    await planTx(async (c) => {
      const plan = await seedReviewPlan(c, U, AGENT);
      const reviewId = await requestReview(c, U, plan);
      const rows = await asRuntime(c, U, 'SELECT id FROM runtime.plan_review WHERE id = $1', [
        reviewId,
      ]);
      expect(rows).toEqual([{ id: reviewId }]);
      const insert = `INSERT INTO runtime.plan_review (id, plan_id, user_id, commit_sha, base_sha)
        VALUES ($1, $2, $3, $4, $5)`;
      const params = [randomUlid(), plan.planId, U, COMMIT_SHA, BASE_SHA];
      await expectDenied(c, insert, params, PG_INSUFFICIENT_PRIVILEGE);
      const update = "UPDATE runtime.plan_review SET status = 'failed' WHERE id = $1";
      await expectDenied(c, update, [reviewId], PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it('reads preload_skills false for a sub-agent row inserted without it', async () => {
    await planTx(async (c) => {
      const child = await seedSubAgent(c, U, AGENT);
      const sql = 'SELECT preload_skills FROM runtime.sub_agent WHERE child_task_id = $1';
      expect(await asOwner(c, U, sql, [child])).toEqual([{ preload_skills: false }]);
    });
  });
});
