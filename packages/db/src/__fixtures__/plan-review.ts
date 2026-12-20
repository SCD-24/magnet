import type pg from 'pg';
import { randomUlid } from './db.js';
import { asOwner, asRole, callPlan, createArgs, seedTask } from './plan.js';

export const RUNTIME_ROLE = 'runtime_service';
const SHA_LENGTH = 40;
export const BASE_SHA = 'b'.repeat(SHA_LENGTH);
export const COMMIT_SHA = 'c'.repeat(SHA_LENGTH);

type Row = Record<string, unknown>;

export interface ReviewPlan {
  lead: string;
  planId: string;
}

export interface Reviewer {
  subAgentId: string;
  childTaskId: string;
}

export interface StartedReview extends Reviewer {
  reviewId: string;
}

const REVIEWER_SQL = `INSERT INTO runtime.sub_agent (id, user_id, agent_id, parent_task_id,
    root_task_id, child_task_id, depth, name, brief, tools_ceiling, status, plan_id, review_id)
  VALUES ($1, $2, $3, $4, $4, $5, 1, 'reviewer', 'b', '[]', 'running', $6, $7)`;

export async function seedReviewPlan(
  c: pg.Client,
  user: string,
  agent: string,
  baseSha: string | null = BASE_SHA,
): Promise<ReviewPlan> {
  const lead = await seedTask(c, user, agent);
  const args = baseSha === null ? createArgs() : createArgs({ base_sha: baseSha });
  const { plan } = await callPlan(c, user, 'create', lead, args);
  return { lead, planId: plan.id };
}

export async function seedReviewer(
  c: pg.Client,
  user: string,
  agent: string,
  link: { planId: string; reviewId: string },
  inheritedTaint: string[] = [],
): Promise<Reviewer> {
  const childTaskId = await seedTask(c, user, agent, inheritedTaint);
  const subAgentId = randomUlid();
  const params = [subAgentId, user, agent, randomUlid(), childTaskId, link.planId, link.reviewId];
  await asOwner(c, user, REVIEWER_SQL, params);
  return { subAgentId, childTaskId };
}

export async function asRuntime<T extends pg.QueryResultRow = Row>(
  c: pg.Client,
  user: string,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  await asRole(c, RUNTIME_ROLE, user);
  return (await c.query<T>(sql, params)).rows;
}

export async function requestReview(c: pg.Client, user: string, plan: ReviewPlan): Promise<string> {
  const args = { plan: plan.planId, commit: COMMIT_SHA };
  const res = await callPlan<{ review_id: string }>(c, user, 'request_review', plan.lead, args);
  return res.review_id;
}

export async function startReview(
  c: pg.Client,
  user: string,
  agent: string,
  plan: ReviewPlan,
  inheritedTaint: string[] = [],
): Promise<StartedReview> {
  const reviewId = await requestReview(c, user, plan);
  const link = { planId: plan.planId, reviewId };
  const reviewer = await seedReviewer(c, user, agent, link, inheritedTaint);
  await asRuntime(c, user, 'SELECT runtime.plan_review_started($1)', [reviewer.childTaskId]);
  return { reviewId, ...reviewer };
}

export async function readReview(c: pg.Client, user: string, reviewId: string): Promise<Row> {
  const rows = await asOwner(c, user, 'SELECT * FROM runtime.plan_review WHERE id = $1', [
    reviewId,
  ]);
  return rows[0]!;
}

export function readFindings(c: pg.Client, user: string, planId: string): Promise<Row[]> {
  const sql = 'SELECT * FROM runtime.plan_finding WHERE plan_id = $1 ORDER BY severity, text, id';
  return asOwner(c, user, sql, [planId]);
}

export async function setSubAgentStatus(
  c: pg.Client,
  user: string,
  subAgentId: string,
  status: string,
): Promise<void> {
  const sql = 'UPDATE runtime.sub_agent SET status = $2 WHERE id = $1 AND user_id = $3';
  await asOwner(c, user, sql, [subAgentId, status, user]);
}
