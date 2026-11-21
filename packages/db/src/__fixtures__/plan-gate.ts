import type pg from 'pg';
import { expect } from 'vitest';
import { randomUlid } from './db.js';
import { putDevSetting } from './dev-settings.js';
import {
  asOwner,
  asRole,
  callPlan,
  createArgs,
  PLAN_REFUSAL_STATE,
  type PlanArgs,
  seedTask,
  setTaskStatus,
  taskItem,
} from './plan.js';
import { BASE_SHA, startReview } from './plan-review.js';
import { COMMIT, RUNTIME_ROLE, seedResult, seedRun, seedRunning } from './repo-checks.js';

/**
 * Shared helpers for the DB-gated tests of the ship gate (0199, 0200): a plan whose gate passes,
 * a running gate run, the facts agent-runtime sends, and calls of the gate functions.
 */

/** Hex digits of a commit sha. */
const SHA_LENGTH = 40;
/** The head commit a gate run checked out: the commit the seeded verify and review are on. */
export const HEAD = COMMIT;
/** A remote base commit. */
export const REMOTE = 'd'.repeat(SHA_LENGTH);
/** A commit other than HEAD. */
export const OTHER_COMMIT = 'e'.repeat(SHA_LENGTH);
/** Role the Platform API calls the user's gate functions as. */
export const USER_ROLE = 'platform_api_plans';

type Row = Record<string, unknown>;

/** A plan seeded for the gate: its lead task, its id and its passed review. */
export interface GatePlan {
  lead: string;
  planId: string;
  reviewId: string;
}

/** One clause of a computed gate. */
export interface Clause {
  id: string;
  ok: boolean;
  detail: string;
}

/** The answer of plan_gate_finish. */
export interface GateAnswer {
  gate: { state: string; commit: string; clauses: Clause[]; check_files: string[] };
  required: boolean;
  ready: boolean;
  mode: string | null;
  force_with_lease: boolean;
  plan: { id: string; status: string };
  refused?: string;
}

/**
 * The facts of a clean change: base on head and on the known remote base, no check file, no
 * skip marker, a complete change list and no secret, with `extra` over them.
 * @param extra facts to override or add
 * @returns the facts
 */
export function facts(extra: Row = {}): Row {
  return {
    base_is_ancestor: true,
    remote_base_sha: REMOTE,
    changes_base_sha: BASE_SHA,
    base_on_remote_base: true,
    check_files: [],
    skip_markers: [],
    changes_truncated: false,
    secrets_clean: true,
    secrets_count: 0,
    ...extra,
  };
}

/**
 * Seeds a plan of `agent` on branch `feature/x` with its one task done, a passed plan-scope verify
 * run with a fast result on HEAD and a passed review of HEAD: every clause the store decides is ok.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param agent the agent that owns the plan
 * @param extra create arguments to override or add
 * @returns the lead task, the plan and the review
 */
export async function seedGatePlan(
  c: pg.Client,
  user: string,
  agent: string,
  extra: PlanArgs = {},
): Promise<GatePlan> {
  const lead = await seedTask(c, user, agent);
  const args = createArgs({ tasks: [taskItem('t1')], base_sha: BASE_SHA, branch: 'feature/x' });
  const { plan } = await callPlan(c, user, 'create', lead, { ...args, ...extra });
  await setTaskStatus(c, user, plan.id, 't1', 'done');
  const run = randomUlid();
  await seedRun(c, user, { id: run, agentId: agent, planId: plan.id }, verifyRun());
  await seedResult(c, user, run);
  const review = await startReview(c, user, agent, { lead, planId: plan.id });
  const pass = { verdict: 'pass', summary: 'Looks right.', findings: [] };
  await callPlan(c, user, 'record_review', review.childTaskId, pass);
  return { lead, planId: plan.id, reviewId: review.reviewId };
}

/** The columns of a passed plan-scope verify run on HEAD. */
const verifyRun = (): Row => ({ scope: 'plan', commit_sha: HEAD, finished_at: '2020-01-01Z' });

/**
 * Seeds a running gate run of the plan at `commit` (HEAD unless given), with `args`.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param run the agent and the plan
 * @param opts the run's args and commit
 * @returns the run id
 */
export async function seedGateRun(
  c: pg.Client,
  user: string,
  run: { agentId: string; planId: string },
  opts: { args?: Row; commit?: string } = {},
): Promise<string> {
  const id = randomUlid();
  const cols = { kind: 'gate', scope: null, wave: null, commit_sha: opts.commit ?? HEAD };
  await seedRunning(
    c,
    user,
    { id, ...run },
    { ...cols, args: opts.args ?? { has_pr_tool: false } },
  );
  return id;
}

/**
 * Calls runtime.plan_gate_finish as agent-runtime under `user`.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param runId the gate run
 * @param f the facts
 * @returns the answer
 */
export async function finishGate(
  c: pg.Client,
  user: string,
  runId: string,
  f: unknown,
): Promise<GateAnswer> {
  await asRole(c, RUNTIME_ROLE, user);
  const sql = 'SELECT runtime.plan_gate_finish($1, $2::jsonb) AS r';
  const res = await c.query<{ r: GateAnswer }>(sql, [runId, JSON.stringify(f)]);
  return res.rows[0]!.r;
}

/**
 * Runs one statement as `role` under `user`.
 * @param c the client holding the transaction
 * @param role the role
 * @param user the tenant
 * @param sql the statement
 * @param params its parameters
 * @returns the value of the column `r` of the first row
 */
export async function callAs<T = Row>(
  c: pg.Client,
  role: string,
  user: string,
  sql: string,
  params: unknown[] = [],
): Promise<T> {
  await asRole(c, role, user);
  return (await c.query<{ r: T }>(sql, params)).rows[0]!.r;
}

/**
 * Expects a statement run as `role` to be refused with exactly `code`, then restores the
 * transaction.
 * @param c the client holding the transaction
 * @param call the role, the tenant, the statement and its parameters
 * @param code the error code
 */
export async function expectGateRefused(
  c: pg.Client,
  call: { role: string; user: string; sql: string; params: unknown[] },
  code: string,
): Promise<void> {
  await c.query('SAVEPOINT gate_refused');
  await expect(callAs(c, call.role, call.user, call.sql, call.params)).rejects.toMatchObject({
    code: PLAN_REFUSAL_STATE,
    message: code,
  });
  await c.query('ROLLBACK TO gate_refused');
}

/**
 * Sets the dev setting of `agent` as the owner.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param agent the agent
 * @param setting the gate requirement and force-with-lease
 * @returns the written store rows, one per key given
 */
export async function seedDevSetting(
  c: pg.Client,
  user: string,
  agent: string,
  setting: { require_gate?: boolean; force_with_lease?: boolean } = { require_gate: true },
): Promise<Row[]> {
  const rows: Row[] = [];
  for (const [key, value] of Object.entries(setting)) {
    if (value !== undefined) rows.push(await putDevSetting(c, user, 'agent', agent, key, value));
  }
  return rows;
}

/**
 * Reads the gate row of a plan as the owner; undefined without one.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param planId the plan
 * @returns the row
 */
export async function readGate(
  c: pg.Client,
  user: string,
  planId: string,
): Promise<Row | undefined> {
  return (
    await asOwner(c, user, 'SELECT * FROM runtime.plan_gate WHERE plan_id = $1', [planId])
  )[0];
}

/**
 * Reads one verify run as the owner.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param runId the run
 * @returns the row
 */
export async function readRun(c: pg.Client, user: string, runId: string): Promise<Row> {
  return (await asOwner(c, user, 'SELECT * FROM runtime.verify_run WHERE id = $1', [runId]))[0]!;
}

/**
 * The ids of the clauses that are not ok.
 * @param answer the answer of plan_gate_finish
 * @returns the ids
 */
export const failing = (answer: GateAnswer): string[] =>
  answer.gate.clauses.filter((x) => !x.ok).map((x) => x.id);

/**
 * The clause `id` of an answer.
 * @param answer the answer of plan_gate_finish
 * @param id the clause id
 * @returns the clause
 */
export const clause = (answer: GateAnswer, id: string): Clause | undefined =>
  answer.gate.clauses.find((x) => x.id === id);
