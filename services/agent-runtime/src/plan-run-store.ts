import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { jsonbText } from './plan-run-text.js';

/** The tier of an approved check. */
export type CheckTier = 'setup' | 'fast' | 'slow';

/** The plan a verify run belongs to. */
export interface PlanRunPlan {
  id: string;
  agentId: string;
  repoKey: string;
  branch: string | null;
  baseSha: string | null;
  baseRef: string | null;
  status: string;
}

/** One runtime.verify_run row, joined with its plan. */
export interface PlanRunRow {
  id: string;
  agentId: string;
  kind: string;
  scope: string | null;
  wave: number | null;
  repoPath: string | null;
  commitSha: string | null;
  rerunId: string | null;
  state: string;
  error: string | null;
  args: Record<string, unknown>;
  requestedTaskId: string | null;
  taskIds: string[];
  startedAt: Date | null;
  plan: PlanRunPlan;
}

/** One enabled approved check of a repository. */
export interface ApprovedCheck {
  id: string;
  tier: CheckTier;
  command: string;
  scriptSha256: string;
  approvalHash: string;
  reportPath: string | null;
  timeoutS: number;
}

/** One test of a result, as runtime.plan_verify_test_ok accepts it. */
export interface VerifyTestIn {
  name: string;
  outcome: 'passed' | 'failed' | 'skipped';
  duration_ms: number;
}

/** One attempt of one check, with exactly the keys runtime.plan_verify_result_ok accepts. */
export interface VerifyResultIn {
  check_id: string;
  attempt: number;
  tier: CheckTier;
  command: string;
  timed_out: boolean;
  ran: boolean;
  script_changed: boolean;
  exit_code?: number;
  duration_ms?: number;
  script_text?: string;
  script_sha256?: string;
  output_tail?: string;
  tests?: VerifyTestIn[];
}

/** The answer of runtime.plan_verify_finish, as far as agent-runtime reads it. */
export interface VerifyAnswer {
  done: string[];
  escalate: boolean;
  run_passed: boolean;
  unmerged: string[];
}

/** One stored runtime.verify_result row. */
export interface StoredResult {
  checkId: string;
  attempt: number;
  tier: CheckTier;
  exitCode: number | null;
  durationMs: number | null;
  timedOut: boolean;
  ran: boolean;
  flaky: boolean;
  scriptChanged: boolean;
  outputTail: string;
}

/** A plan task in a run's scope and its status. */
export interface TaskState {
  id: string;
  status: string;
}

/** The answer of runtime.plan_run_start. */
export interface StartedRun {
  state: string;
  commit: string;
  startedAt: Date;
}

/** Every read and write agent-runtime makes for one user's plan runs. */
export interface PlanRunStore {
  loadRun(runId: string): Promise<PlanRunRow | undefined>;
  approvedChecks(repoKey: string): Promise<ApprovedCheck[]>;
  taskHeads(planId: string, taskIds: string[]): Promise<Map<string, string>>;
  storedResults(runId: string): Promise<StoredResult[]>;
  taskStates(planId: string, taskIds: string[]): Promise<TaskState[]>;
  changedCards(repoKey: string, checkIds: string[]): Promise<Set<string>>;
  startRun(runId: string, commit: string): Promise<StartedRun>;
  finishVerify(
    runId: string,
    results: VerifyResultIn[],
    facts: { unmerged_task_ids: string[] },
  ): Promise<VerifyAnswer>;
  failRun(runId: string, state: 'failed' | 'lost', error: string): Promise<void>;
}

const LOAD_RUN = `SELECT r.id, r.agent_id, r.kind, r.scope, r.wave, r.repo_path, r.commit_sha,
    r.rerun_id, r.state, r.error, r.args, r.requested_task_id, r.task_ids, r.started_at,
    p.id AS plan_id, p.agent_id AS plan_agent_id, p.repo_key, p.branch, p.base_sha, p.base_ref,
    p.status AS plan_status
  FROM runtime.verify_run r
  JOIN runtime.plan p ON p.id = r.plan_id AND p.user_id = r.user_id
  WHERE r.id = $1 AND r.user_id = current_setting('app.user_id', true)`;

const APPROVED_CHECKS = `SELECT id, tier, command, script_sha256, approval_hash, report_path,
    timeout_s
  FROM runtime.repo_check
  WHERE repo_key = $1 AND enabled AND user_id = current_setting('app.user_id', true)
  ORDER BY id`;

/**
 * The row choice of runtime.plan_task_unmerged (0191): the newest sub-agent row of the task, then
 * its head. A newest row without a head in a state 0191 calls unmerged answers '' (no proof).
 */
const TASK_HEADS = `SELECT DISTINCT ON (s.plan_task_id) s.plan_task_id AS task_id,
    CASE WHEN s.workspace_head_sha IS NULL
        AND s.workspace_state IN ('pending', 'ready', 'kept', 'conflict', 'uncommitted')
      THEN '' ELSE s.workspace_head_sha END AS head
  FROM runtime.sub_agent s
  WHERE s.plan_id = $1 AND s.plan_task_id = ANY ($2::text[])
    AND s.user_id = current_setting('app.user_id', true)
    AND s.review_id IS NULL AND s.isolation = 'workspace' AND s.workspace_repo IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM runtime.sub_agent h
      WHERE h.id = s.parent_sub_agent_id AND h.user_id = s.user_id
        AND h.plan_id = s.plan_id AND h.plan_task_id = s.plan_task_id)
  ORDER BY s.plan_task_id, s.created_at DESC, s.id DESC`;

const STORED_RESULTS = `SELECT check_id, attempt, tier, exit_code, duration_ms, timed_out, ran,
    flaky, script_changed, output_tail
  FROM runtime.verify_result
  WHERE run_id = $1 AND user_id = current_setting('app.user_id', true)
  ORDER BY check_id, attempt`;

const TASK_STATES = `SELECT id, status FROM runtime.plan_task
  WHERE plan_id = $1 AND id = ANY ($2::text[]) AND user_id = current_setting('app.user_id', true)`;

const CHANGED_CARDS = `SELECT DISTINCT check_id FROM runtime.repo_check_proposal
  WHERE repo_key = $1 AND check_id = ANY ($2::text[]) AND state = 'pending'
    AND source = 'changed' AND user_id = current_setting('app.user_id', true)`;

interface RunDbRow {
  id: string;
  agent_id: string;
  kind: string;
  scope: string | null;
  wave: number | null;
  repo_path: string | null;
  commit_sha: string | null;
  rerun_id: string | null;
  state: string;
  error: string | null;
  args: Record<string, unknown> | null;
  requested_task_id: string | null;
  task_ids: unknown;
  started_at: Date | null;
  plan_id: string;
  plan_agent_id: string;
  repo_key: string;
  branch: string | null;
  base_sha: string | null;
  base_ref: string | null;
  plan_status: string;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function runOf(r: RunDbRow): PlanRunRow {
  const plan = {
    ...{ id: r.plan_id, agentId: r.plan_agent_id, repoKey: r.repo_key, branch: r.branch },
    ...{ baseSha: r.base_sha, baseRef: r.base_ref, status: r.plan_status },
  };
  return {
    ...{ id: r.id, agentId: r.agent_id, kind: r.kind, scope: r.scope, wave: r.wave },
    ...{ repoPath: r.repo_path, commitSha: r.commit_sha, rerunId: r.rerun_id, state: r.state },
    ...{ error: r.error, args: r.args ?? {}, requestedTaskId: r.requested_task_id },
    ...{ taskIds: strings(r.task_ids), startedAt: r.started_at, plan },
  };
}

interface CheckDbRow {
  id: string;
  tier: CheckTier;
  command: string;
  script_sha256: string;
  approval_hash: string;
  report_path: string | null;
  timeout_s: number;
}

function checkOf(r: CheckDbRow): ApprovedCheck {
  return {
    ...{ id: r.id, tier: r.tier, command: r.command, scriptSha256: r.script_sha256 },
    ...{ approvalHash: r.approval_hash, reportPath: r.report_path, timeoutS: r.timeout_s },
  };
}

interface ResultDbRow {
  check_id: string;
  attempt: number;
  tier: CheckTier;
  exit_code: number | null;
  duration_ms: number | null;
  timed_out: boolean;
  ran: boolean;
  flaky: boolean;
  script_changed: boolean;
  output_tail: string;
}

function resultOf(r: ResultDbRow): StoredResult {
  return {
    ...{ checkId: r.check_id, attempt: r.attempt, tier: r.tier, exitCode: r.exit_code },
    ...{ durationMs: r.duration_ms, timedOut: r.timed_out, ran: r.ran, flaky: r.flaky },
    ...{ scriptChanged: r.script_changed, outputTail: r.output_tail },
  };
}

type Query = <R extends pg.QueryResultRow>(sql: string, params: unknown[]) => Promise<R[]>;

/** The reads of one user's plan runs, each in its own user-scoped transaction. */
function reads(query: Query): Omit<PlanRunStore, 'startRun' | 'finishVerify' | 'failRun'> {
  return {
    loadRun: async (runId) => (await query<RunDbRow>(LOAD_RUN, [runId])).map(runOf)[0],
    approvedChecks: async (key) => (await query<CheckDbRow>(APPROVED_CHECKS, [key])).map(checkOf),
    taskHeads: async (planId, ids) => {
      const rows = await query<{ task_id: string; head: string | null }>(TASK_HEADS, [planId, ids]);
      return new Map(rows.flatMap((r) => (r.head === null ? [] : [[r.task_id, r.head] as const])));
    },
    storedResults: async (runId) =>
      (await query<ResultDbRow>(STORED_RESULTS, [runId])).map(resultOf),
    taskStates: (planId, ids) => query<TaskState>(TASK_STATES, [planId, ids]),
    changedCards: async (key, ids) => {
      const rows = await query<{ check_id: string }>(CHANGED_CARDS, [key, ids]);
      return new Set(rows.map((r) => r.check_id));
    },
  };
}

/** The writes of one user's plan runs, each through a function only runtime_service may call. */
function writes(query: Query): Pick<PlanRunStore, 'startRun' | 'finishVerify' | 'failRun'> {
  return {
    startRun: async (runId, commit) => {
      const sql = 'SELECT runtime.plan_run_start($1, $2) AS r';
      const [row] = await query<{ r: { state: string; commit: string; started_at: string } }>(sql, [
        runId,
        commit,
      ]);
      const r = row?.r;
      if (r === undefined) throw new Error('plan_run_start: no answer');
      return { state: r.state, commit: r.commit, startedAt: new Date(r.started_at) };
    },
    finishVerify: async (runId, results, facts) => {
      const sql = 'SELECT runtime.plan_verify_finish($1, $2::jsonb, $3::jsonb) AS r';
      const params = [runId, jsonbText(results), jsonbText(facts)];
      const [row] = await query<{ r: VerifyAnswer }>(sql, params);
      if (row === undefined) throw new Error('plan_verify_finish: no answer');
      return row.r;
    },
    failRun: async (runId, state, error) => {
      await query('SELECT runtime.plan_run_fail($1, $2, $3)', [runId, state, error]);
    },
  };
}

/**
 * The plan-run store of one user: every read and write runs inside `withUserContext`, as the
 * pool's login (runtime_service), with parameterised SQL only.
 * @param pool - the runtime's pool.
 * @param userId - the tenant.
 * @returns the store's operations.
 */
export function planRunStore(pool: pg.Pool, userId: string): PlanRunStore {
  const query: Query = (sql, params) =>
    withUserContext(pool, userId, async (c) => (await c.query(sql, params)).rows);
  return { ...reads(query), ...writes(query) };
}
