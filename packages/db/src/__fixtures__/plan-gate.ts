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

const SHA_LENGTH = 40;
export const HEAD = COMMIT;
export const REMOTE = 'd'.repeat(SHA_LENGTH);
export const OTHER_COMMIT = 'e'.repeat(SHA_LENGTH);
export const USER_ROLE = 'platform_api_plans';

type Row = Record<string, unknown>;

export interface GatePlan {
  lead: string;
  planId: string;
  reviewId: string;
}

export interface Clause {
  id: string;
  ok: boolean;
  detail: string;
}

export interface GateAnswer {
  gate: { state: string; commit: string; clauses: Clause[]; check_files: string[] };
  required: boolean;
  ready: boolean;
  mode: string | null;
  force_with_lease: boolean;
  plan: { id: string; status: string };
  refused?: string;
}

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

const verifyRun = (): Row => ({ scope: 'plan', commit_sha: HEAD, finished_at: '2020-01-01Z' });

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

export async function readGate(
  c: pg.Client,
  user: string,
  planId: string,
): Promise<Row | undefined> {
  return (
    await asOwner(c, user, 'SELECT * FROM runtime.plan_gate WHERE plan_id = $1', [planId])
  )[0];
}

export async function readRun(c: pg.Client, user: string, runId: string): Promise<Row> {
  return (await asOwner(c, user, 'SELECT * FROM runtime.verify_run WHERE id = $1', [runId]))[0]!;
}

export const failing = (answer: GateAnswer): string[] =>
  answer.gate.clauses.filter((x) => !x.ok).map((x) => x.id);

export const clause = (answer: GateAnswer, id: string): Clause | undefined =>
  answer.gate.clauses.find((x) => x.id === id);
