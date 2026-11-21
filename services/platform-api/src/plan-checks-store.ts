/**
 * The reads of a plan's checks: the approved checks of the plan's repository, the proposals that
 * wait for the user, the repository's "no checks" setting and the plan's newest verify runs.
 * Every read runs on a client inside the caller's user context, so row-level security keeps it to
 * the caller. Parameterised SQL only. Everything a check printed is repository-controlled data.
 */
import { PLAN_VIEW_MAX_RUNS, VERIFY_VIEW_OUTPUT_MAX } from '@magnet/api-contract/plan-view';
import type {
  CheckProposalView,
  PlanCheckHealth,
  PlanChecksView,
  RepoCheckView,
  VerifyResultView,
  VerifyRunView,
} from '@magnet/api-contract/plan-view';
import { CHECK_PROPOSALS_MAX } from '@magnet/api-contract/plan';
import type pg from 'pg';
import { readDevSettings } from './development-store.js';
import { loadCheckHealth } from './plan-check-health.js';

/** The plan fields {@link loadPlanChecks} reads. */
export interface PlanChecksKey {
  id: string;
  repo_key: string;
}

/** The setup check first, then fast, then slow; by id within a tier. */
const APPROVED_SQL = `SELECT c.id, c.tier, c.command, c.script_text, c.script_sha256,
    c.approval_hash, c.paths, c.affected_command, c.report_path, c.timeout_s, c.enabled,
    c.approved_at, c.script_bound
  FROM runtime.repo_check c WHERE c.repo_key = $1
  ORDER BY CASE c.tier WHEN 'setup' THEN 0 WHEN 'fast' THEN 1 ELSE 2 END, c.id`;

/** The approved check with the proposal's check id is what the proposal replaces. */
const PENDING_SQL = `SELECT r.check_id, r.approval_hash, r.tier, r.command, r.script_text, r.paths,
    r.affected_command, r.report_path, r.timeout_s, r.source, r.script_bound, r.proposed_at,
    k.id IS NOT NULL AS replaces, k.tier AS prev_tier, k.command AS prev_command,
    k.script_text AS prev_script_text, k.script_bound AS prev_script_bound
  FROM runtime.repo_check_proposal r
  LEFT JOIN runtime.repo_check k
    ON k.user_id = r.user_id AND k.repo_key = r.repo_key AND k.id = r.check_id
  WHERE r.repo_key = $1 AND r.state = 'pending'
  ORDER BY r.proposed_at, r.approval_hash LIMIT ${String(CHECK_PROPOSALS_MAX)}`;

const RUNS_SQL = `SELECT v.id, v.kind, v.scope, v.wave, v.commit_sha, v.state, v.error,
    v.created_at, v.finished_at
  FROM runtime.verify_run v WHERE v.plan_id = $1
  ORDER BY v.created_at DESC, v.id DESC LIMIT ${String(PLAN_VIEW_MAX_RUNS)}`;

/** $1 run ids, $2 characters of output kept (the last ones). */
const RESULTS_SQL = `SELECT x.run_id, x.check_id, x.attempt, x.tier, x.command, x.exit_code,
    coalesce(x.duration_ms, 0) AS duration_ms, x.timed_out, x.ran, x.flaky, x.script_changed,
    right(x.output_tail, $2::int) AS output_tail
  FROM runtime.verify_result x WHERE x.run_id = ANY($1::text[])
  ORDER BY x.run_id, x.check_id, x.attempt`;

/** $1 plan ids: the plans whose repository has a pending proposal. */
const PENDING_PLANS_SQL = `SELECT p.id FROM runtime.plan p WHERE p.id = ANY($1::text[])
  AND EXISTS (SELECT 1 FROM runtime.repo_check_proposal r
    WHERE r.repo_key = p.repo_key AND r.state = 'pending')`;

/** The savepoint the health reads run in, so a failed one does not abort the caller's transaction. */
const HEALTH_SAVEPOINT = 'plan_check_health';

type Row = Record<string, unknown>;
type When = Date | string;

/** A timestamp as an ISO string. */
function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

/** An approved check as the view has it. */
function toApproved(r: Row): RepoCheckView {
  return { ...(r as unknown as RepoCheckView), approved_at: iso(r['approved_at'] as When) };
}

/** A proposal as the view has it; `previous` is the approved check it replaces. */
function toProposal(r: Row): CheckProposalView {
  const { prev_tier, prev_command, prev_script_text, prev_script_bound, ...rest } = r;
  const previous =
    rest['replaces'] === true
      ? {
          tier: prev_tier,
          command: prev_command,
          script_text: prev_script_text,
          script_bound: prev_script_bound,
        }
      : null;
  return {
    ...(rest as unknown as CheckProposalView),
    previous: previous as CheckProposalView['previous'],
    proposed_at: iso(rest['proposed_at'] as When),
  };
}

/** A result row as the view has it, without the run it belongs to. */
function toResult(r: Row): VerifyResultView {
  const kept = Object.entries(r).filter(([key]) => key !== 'run_id');
  return Object.fromEntries(kept) as unknown as VerifyResultView;
}

/** A run row with its results. */
function toRun(r: Row, results: Row[]): VerifyRunView {
  return {
    ...(r as unknown as VerifyRunView),
    created_at: iso(r['created_at'] as When),
    finished_at: r['finished_at'] === null ? null : iso(r['finished_at'] as When),
    results: results.filter((x) => x['run_id'] === r['id']).map(toResult),
  };
}

/**
 * The health lists inside a savepoint; a failed read rolls back to it and answers 'unavailable',
 * never empty lists.
 */
async function readHealth(c: pg.ClientBase, plan: PlanChecksKey): Promise<PlanCheckHealth> {
  await c.query(`SAVEPOINT ${HEALTH_SAVEPOINT}`);
  try {
    const health = await loadCheckHealth(c, plan);
    await c.query(`RELEASE SAVEPOINT ${HEALTH_SAVEPOINT}`);
    return health;
  } catch {
    await c.query(`ROLLBACK TO SAVEPOINT ${HEALTH_SAVEPOINT}`);
    return { state: 'unavailable' };
  }
}

/**
 * The checks of the plan's repository as the plan detail shows them: the approved checks (setup,
 * fast, then slow; by id), the pending proposals oldest first, the "no checks" setting and the
 * plan's last PLAN_VIEW_MAX_RUNS verify runs newest first with their results, each output cut to
 * its last VERIFY_VIEW_OUTPUT_MAX characters, and the `health` of the repository's checks
 * (`unavailable` when its reads failed).
 * @param c - a client inside the caller's user context.
 * @param plan - the plan's id and repository key; the key is never taken from a request.
 */
export async function loadPlanChecks(
  c: pg.ClientBase,
  plan: PlanChecksKey,
): Promise<PlanChecksView> {
  const rows = async (sql: string, params: unknown[]): Promise<Row[]> =>
    (await c.query<Row>(sql, params)).rows;
  const approved = (await rows(APPROVED_SQL, [plan.repo_key])).map(toApproved);
  const pending = (await rows(PENDING_SQL, [plan.repo_key])).map(toProposal);
  const { values } = await readDevSettings(c, null, plan.repo_key);
  const runs = await rows(RUNS_SQL, [plan.id]);
  const ids = runs.map((r) => r['id']);
  const results = ids.length === 0 ? [] : await rows(RESULTS_SQL, [ids, VERIFY_VIEW_OUTPUT_MAX]);
  return {
    repo_key: plan.repo_key,
    no_checks: values.no_checks?.value === true,
    approved,
    pending,
    runs: runs.map((r) => toRun(r, results)),
    health: await readHealth(c, plan),
  };
}

/**
 * The plans among `planIds` whose repository has a pending check proposal, in one query.
 * @param c - a client inside the caller's user context.
 * @param planIds - the plans.
 * @returns the ids of those plans; empty when `planIds` is.
 */
export async function pendingCheckPlans(c: pg.ClientBase, planIds: string[]): Promise<Set<string>> {
  if (planIds.length === 0) return new Set();
  const res = await c.query<{ id: string }>(PENDING_PLANS_SQL, [planIds]);
  return new Set(res.rows.map((r) => r.id));
}
