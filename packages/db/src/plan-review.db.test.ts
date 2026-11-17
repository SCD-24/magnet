import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import { dbUrl, fixture, reapplyMigrationSql } from './__fixtures__/db.js';
import {
  callPlan,
  expectRefused,
  type PlanArgs,
  planTx,
  seedSubAgent,
  seedTask,
} from './__fixtures__/plan.js';
import {
  BASE_SHA,
  COMMIT_SHA,
  readFindings,
  readReview,
  requestReview,
  type ReviewPlan,
  seedReviewer,
  seedReviewPlan,
  setSubAgentStatus,
  type StartedReview,
  startReview,
} from './__fixtures__/plan-review.js';

const FUNCTIONS_FILE = '0182_plan_review_functions.sql';
const U = fixture('RA');
const AGENT = fixture('RB');
const OTHER_AGENT = fixture('RC');
const MAX_REVIEWS = 20;
const MAX_FINDINGS = 200;
const CONTEXT = 'Check the parser change.';
const BLOCKING = { severity: 'blocking', file: 'src/parser.ts', line: 3, text: 'Breaks input.' };
const MINOR = { severity: 'minor', text: 'Rename the helper.' };

/** The p_args of a record with `findings`. */
const recordArgs = (findings: PlanArgs[], extra: PlanArgs = {}): PlanArgs => ({
  verdict: 'changes_requested',
  summary: 'Two issues.',
  findings,
  ...extra,
});

/** Records the review of `review` as its reviewer's own task. */
function record(
  c: pg.Client,
  review: StartedReview,
  args: PlanArgs,
  tainted = false,
): Promise<{ review_id: string; verdict: string; findings: number }> {
  return callPlan(c, U, 'record_review', review.childTaskId, args, tainted);
}

/** Expects record_review from `taskId` to refuse with `code`. */
function recordRefused(c: pg.Client, taskId: string, args: PlanArgs, code: string): Promise<void> {
  return expectRefused(c, U, { fn: 'record_review', taskId, args }, code);
}

/** Expects request_review from `taskId` to refuse with `code`. */
function requestRefused(c: pg.Client, taskId: string, args: PlanArgs, code: string): Promise<void> {
  return expectRefused(c, U, { fn: 'request_review', taskId, args }, code);
}

const requestArgs = (plan: ReviewPlan, extra: PlanArgs = {}): PlanArgs => ({
  plan: plan.planId,
  commit: COMMIT_SHA,
  ...extra,
});

describe.skipIf(!dbUrl)('plan functions: request_review (0182, integration)', () => {
  it('stores a requested review of base..commit with its context', async () => {
    await planTx(async (c) => {
      const plan = await seedReviewPlan(c, U, AGENT);
      const args = requestArgs(plan, { context: CONTEXT });
      const res = await callPlan<{ review_id: string; plan: { id: string } }>(
        c,
        U,
        'request_review',
        plan.lead,
        args,
      );
      expect(res.plan.id).toBe(plan.planId);
      expect(await readReview(c, U, res.review_id)).toMatchObject({
        plan_id: plan.planId,
        commit_sha: COMMIT_SHA,
        base_sha: BASE_SHA,
        context: CONTEXT,
        status: 'requested',
        sub_agent_id: null,
        tainted: false,
      });
    });
  });

  it('refuses sub-agents, a plan that is not open and bad arguments', async () => {
    await planTx(async (c) => {
      const plan = await seedReviewPlan(c, U, AGENT);
      const sub = await seedSubAgent(c, U, AGENT, { planId: plan.planId, planTaskId: 't1' });
      await requestRefused(c, sub, requestArgs(plan), 'plan_lead_only');
      const review = await startReview(c, U, AGENT, plan);
      await requestRefused(c, review.childTaskId, requestArgs(plan), 'plan_lead_only');
      const short = requestArgs(plan, { commit: 'c'.repeat(39) });
      await requestRefused(c, plan.lead, short, 'plan_invalid');
      const long = requestArgs(plan, { context: 'x'.repeat(2001) });
      await requestRefused(c, plan.lead, long, 'plan_invalid');
      const same = requestArgs(plan, { commit: BASE_SHA });
      await requestRefused(c, plan.lead, same, 'plan_review_range');
      await callPlan(c, U, 'state', plan.lead, { plan: plan.planId, to: 'pause' });
      await requestRefused(c, plan.lead, requestArgs(plan), 'plan_not_open');
      const bare = await seedReviewPlan(c, U, OTHER_AGENT, null);
      await requestRefused(c, bare.lead, requestArgs(bare), 'plan_review_range');
    });
  });

  it('refuses a 21st review, failed ones included', async () => {
    await planTx(async (c) => {
      const plan = await seedReviewPlan(c, U, AGENT);
      for (let i = 0; i < MAX_REVIEWS; i += 1) await requestReview(c, U, plan);
      await requestRefused(c, plan.lead, requestArgs(plan), 'plan_cap');
    });
  });

  it('supersedes a requested review and a running one whose reviewer ended', async () => {
    await planTx(async (c) => {
      const plan = await seedReviewPlan(c, U, AGENT);
      const first = await requestReview(c, U, plan);
      const running = await startReview(c, U, AGENT, plan);
      expect(await readReview(c, U, first)).toMatchObject({ status: 'failed' });
      await requestRefused(c, plan.lead, requestArgs(plan), 'plan_review_running');
      expect(await readReview(c, U, running.reviewId)).toMatchObject({ status: 'running' });
      await setSubAgentStatus(c, U, running.subAgentId, 'completed');
      const next = await requestReview(c, U, plan);
      expect(await readReview(c, U, running.reviewId)).toMatchObject({ status: 'failed' });
      expect(await readReview(c, U, next)).toMatchObject({ status: 'requested' });
    });
  });

  it('marks the review of a task with inherited taint tainted', async () => {
    await planTx(async (c) => {
      const plan = await seedReviewPlan(c, U, AGENT);
      const web = await seedTask(c, U, AGENT, ['web']);
      const res = await callPlan<{ review_id: string }>(
        c,
        U,
        'request_review',
        web,
        requestArgs(plan),
        false,
      );
      expect(await readReview(c, U, res.review_id)).toMatchObject({ tainted: true });
    });
  });
});

describe.skipIf(!dbUrl)('plan functions: record_review (0182, integration)', () => {
  it('records the verdict, summary and findings of the own review once', async () => {
    await planTx(async (c) => {
      const plan = await seedReviewPlan(c, U, AGENT);
      const review = await startReview(c, U, AGENT, plan);
      const res = await record(c, review, recordArgs([BLOCKING, MINOR]));
      expect(res).toEqual({
        review_id: review.reviewId,
        verdict: 'changes_requested',
        findings: 2,
      });
      const row = await readReview(c, U, review.reviewId);
      expect(row).toMatchObject({ verdict: 'changes_requested', summary: 'Two issues.' });
      expect(row).toMatchObject({ status: 'recorded', tainted: false });
      expect(row['recorded_at']).not.toBeNull();
      const findings = await readFindings(c, U, plan.planId);
      expect(findings.map((f) => [f['severity'], f['file'], f['line'], f['status']])).toEqual([
        ['blocking', 'src/parser.ts', 3, 'open'],
        ['minor', null, null, 'open'],
      ]);
      expect(findings.every((f) => f['review_id'] === review.reviewId && !f['tainted'])).toBe(true);
      await recordRefused(c, review.childTaskId, recordArgs([MINOR]), 'plan_review_state');
      expect(await readFindings(c, U, plan.planId)).toHaveLength(2);
    });
  });

  it('refuses every task but the reviewer of the running review', async () => {
    await planTx(async (c) => {
      const plan = await seedReviewPlan(c, U, AGENT);
      const review = await startReview(c, U, AGENT, plan);
      const args = recordArgs([MINOR]);
      await recordRefused(c, plan.lead, args, 'plan_reviewer_only');
      const sub = await seedSubAgent(c, U, AGENT, { planId: plan.planId, planTaskId: 't1' });
      await recordRefused(c, sub, args, 'plan_reviewer_only');
      const link = { planId: plan.planId, reviewId: review.reviewId };
      const stranger = await seedReviewer(c, U, AGENT, link);
      await recordRefused(c, stranger.childTaskId, args, 'plan_reviewer_only');
      expect(await readReview(c, U, review.reviewId)).toMatchObject({ status: 'running' });
    });
  });

  it('refuses a review that is requested, failed or recorded', async () => {
    await planTx(async (c) => {
      const plan = await seedReviewPlan(c, U, AGENT);
      const reviewId = await requestReview(c, U, plan);
      const waiting = await seedReviewer(c, U, AGENT, { planId: plan.planId, reviewId });
      const args = recordArgs([MINOR]);
      await recordRefused(c, waiting.childTaskId, args, 'plan_review_state');
      const failed = await startReview(c, U, AGENT, plan);
      await setSubAgentStatus(c, U, failed.subAgentId, 'completed');
      const recorded = await startReview(c, U, AGENT, plan);
      expect(await readReview(c, U, failed.reviewId)).toMatchObject({ status: 'failed' });
      await recordRefused(c, failed.childTaskId, args, 'plan_review_state');
      await record(c, recorded, args);
      await recordRefused(c, recorded.childTaskId, args, 'plan_review_state');
    });
  });

  it('refuses findings over the cap and invalid arguments', async () => {
    await planTx(async (c) => {
      const plan = await seedReviewPlan(c, U, AGENT);
      const review = await startReview(c, U, AGENT, plan);
      const task = review.childTaskId;
      const many = (n: number): PlanArgs[] => Array.from({ length: n }, () => MINOR);
      await recordRefused(c, task, recordArgs(many(MAX_FINDINGS + 1)), 'plan_cap');
      const pass = recordArgs([BLOCKING], { verdict: 'pass' });
      await recordRefused(c, task, pass, 'plan_invalid');
      const severity = recordArgs([{ ...MINOR, severity: 'critical' }]);
      await recordRefused(c, task, severity, 'plan_invalid');
      await recordRefused(c, task, recordArgs([{ ...MINOR, line: 0 }]), 'plan_invalid');
      await recordRefused(c, task, recordArgs([], { verdict: 'maybe' }), 'plan_invalid');
      await recordRefused(c, task, recordArgs([], { summary: '' }), 'plan_invalid');
      await record(c, review, recordArgs(many(MAX_FINDINGS - 1)));
      const next = await startReview(c, U, AGENT, plan);
      await recordRefused(c, next.childTaskId, recordArgs(many(2)), 'plan_cap');
      expect(await readFindings(c, U, plan.planId)).toHaveLength(MAX_FINDINGS - 1);
    });
  });

  it('records the own review whatever review_id p_args names', async () => {
    await planTx(async (c) => {
      const plan = await seedReviewPlan(c, U, AGENT);
      const own = await startReview(c, U, AGENT, plan);
      const other = await requestReview(c, U, await seedReviewPlan(c, U, OTHER_AGENT));
      const res = await record(c, own, recordArgs([MINOR], { review_id: other }));
      expect(res.review_id).toBe(own.reviewId);
      expect(await readReview(c, U, other)).toMatchObject({ status: 'requested', verdict: null });
    });
  });
});

describe.skipIf(!dbUrl)('plan functions: review taint (0182, integration)', () => {
  it('marks the findings and the review of a tainted reviewer task tainted', async () => {
    await planTx(async (c) => {
      const plan = await seedReviewPlan(c, U, AGENT);
      const review = await startReview(c, U, AGENT, plan, ['web']);
      await record(c, review, recordArgs([MINOR]), false);
      expect(await readReview(c, U, review.reviewId)).toMatchObject({ tainted: true });
      const findings = await readFindings(c, U, plan.planId);
      expect(findings.map((f) => f['tainted'])).toEqual([true]);
    });
  });

  it('marks them tainted for p_tainted and leaves an untainted record false', async () => {
    await planTx(async (c) => {
      const plan = await seedReviewPlan(c, U, AGENT);
      const tainted = await startReview(c, U, AGENT, plan);
      await record(c, tainted, recordArgs([MINOR]), true);
      expect(await readReview(c, U, tainted.reviewId)).toMatchObject({ tainted: true });
      const clean = await startReview(c, U, AGENT, plan);
      await record(c, clean, recordArgs([BLOCKING]));
      expect(await readReview(c, U, clean.reviewId)).toMatchObject({ tainted: false });
      const findings = await readFindings(c, U, plan.planId);
      expect(findings.map((f) => [f['review_id'], f['tainted']])).toEqual([
        [clean.reviewId, false],
        [tainted.reviewId, true],
      ]);
    });
  });

  it('re-applies cleanly twice in one transaction', async () => {
    await planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, FUNCTIONS_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });
});
