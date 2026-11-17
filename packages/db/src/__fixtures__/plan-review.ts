import type pg from 'pg';
import { randomUlid } from './db.js';
import { asOwner, asRole, callPlan, createArgs, seedTask } from './plan.js';

/** Shared helpers for the DB-gated tests of the plan review functions (0182). */

/** Role the agent runtime calls the review marks as. */
export const RUNTIME_ROLE = 'runtime_service';
/** Characters of a full commit sha. */
const SHA_LENGTH = 40;
/** The base commit of a seeded plan. */
export const BASE_SHA = 'b'.repeat(SHA_LENGTH);
/** A reviewed commit that differs from the base. */
export const COMMIT_SHA = 'c'.repeat(SHA_LENGTH);

type Row = Record<string, unknown>;

/** A plan seeded for a review and the lead task that created it. */
export interface ReviewPlan {
  lead: string;
  planId: string;
}

/** A reviewer: its runtime.sub_agent row id and the id of its own child task. */
export interface Reviewer {
  subAgentId: string;
  childTaskId: string;
}

/** A review started under its reviewer. */
export interface StartedReview extends Reviewer {
  reviewId: string;
}

const REVIEWER_SQL = `INSERT INTO runtime.sub_agent (id, user_id, agent_id, parent_task_id,
    root_task_id, child_task_id, depth, name, brief, tools_ceiling, status, plan_id, review_id)
  VALUES ($1, $2, $3, $4, $4, $5, 1, 'reviewer', 'b', '[]', 'running', $6, $7)`;

/**
 * Seeds a plan of `agent` from a fresh lead task, with `baseSha` as its base commit.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param agent the agent that owns the plan
 * @param baseSha the plan's base_sha; none when null
 * @returns the lead task and the plan
 */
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

/**
 * Seeds a running reviewer sub-agent of `agent` for a review, with its own child task.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param agent the agent the reviewer belongs to
 * @param link the plan and the review the reviewer works on
 * @param inheritedTaint taint labels the reviewer's task starts with; none by default
 * @returns the sub-agent row id and the child task id
 */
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

/**
 * Calls a runtime review mark (or any statement) as runtime_service under `user`.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param sql the statement
 * @param params its parameters
 * @returns the rows
 */
export async function asRuntime<T extends pg.QueryResultRow = Row>(
  c: pg.Client,
  user: string,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  await asRole(c, RUNTIME_ROLE, user);
  return (await c.query<T>(sql, params)).rows;
}

/**
 * Requests a review of COMMIT_SHA as the lead.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param plan the plan and its lead task
 * @returns the review id
 */
export async function requestReview(c: pg.Client, user: string, plan: ReviewPlan): Promise<string> {
  const args = { plan: plan.planId, commit: COMMIT_SHA };
  const res = await callPlan<{ review_id: string }>(c, user, 'request_review', plan.lead, args);
  return res.review_id;
}

/**
 * Requests a review, seeds its reviewer and marks it started as the runtime does.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param agent the agent that owns the plan
 * @param plan the plan and its lead task
 * @param inheritedTaint taint labels the reviewer's task starts with; none by default
 * @returns the review, its sub-agent row and the reviewer's task
 */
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

/**
 * Reads one review row as the table owner.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param reviewId the review
 * @returns the row
 */
export async function readReview(c: pg.Client, user: string, reviewId: string): Promise<Row> {
  const rows = await asOwner(c, user, 'SELECT * FROM runtime.plan_review WHERE id = $1', [
    reviewId,
  ]);
  return rows[0]!;
}

/**
 * Reads the findings of a plan as the table owner, by severity and text: the rows of one
 * transaction share created_at, so time gives no order.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param planId the plan
 * @returns the rows
 */
export function readFindings(c: pg.Client, user: string, planId: string): Promise<Row[]> {
  const sql = 'SELECT * FROM runtime.plan_finding WHERE plan_id = $1 ORDER BY severity, text, id';
  return asOwner(c, user, sql, [planId]);
}

/**
 * Sets the status of a sub-agent row as the table owner.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param subAgentId the sub-agent row
 * @param status the new status
 */
export async function setSubAgentStatus(
  c: pg.Client,
  user: string,
  subAgentId: string,
  status: string,
): Promise<void> {
  const sql = 'UPDATE runtime.sub_agent SET status = $2 WHERE id = $1 AND user_id = $3';
  await asOwner(c, user, sql, [subAgentId, status, user]);
}
