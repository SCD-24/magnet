/**
 * How the checks of a plan's repository have been running, read from the stored results of the
 * newest verify runs of the user's plans with the plan's repository key: the slowest tests, the
 * flaky tests and checks and the checks over their time budget. Four parameterised, bounded
 * queries on a client inside the caller's user context (row-level security keeps every read to the
 * caller) and one read of the development settings. Test names are repository text: data only.
 */
import {
  BUDGET_SAMPLES,
  CHECKS_MAX_OTHER,
  CHECKS_MAX_SETUP,
  checkBudget,
} from '@magnet/api-contract/plan';
import type { PlanCheckHealth } from '@magnet/api-contract/plan-view';
import type pg from 'pg';
import { readDevSettings } from './development-store.js';
import type { PlanChecksKey } from './plan-checks-store.js';

/** Newest verify runs the lists look at. */
const HEALTH_RUNS = 30;
/** Most tests in a test list. */
const HEALTH_TESTS = 10;
/** Most checks in a check list. */
const HEALTH_CHECKS = 16;
/** Most characters of a test name. */
const HEALTH_NAME_MAX = 300;
/** The newest result of a check and the BUDGET_SAMPLES before it. */
const BUDGET_ROWS = BUDGET_SAMPLES + 1;
/** The budget key of the development settings. */
const BUDGET_KEY = 'check_budget_percent';
/** Percent taken when the setting is not a number; checkBudget turns it into its default. */
const NO_PERCENT = 0;

/** $1 repository key: the newest verify runs of the user's plans with that key. */
const RUNS_CTE = `runs AS (SELECT v.id, v.commit_sha, v.created_at
    FROM runtime.verify_run v JOIN runtime.plan p ON p.id = v.plan_id
    WHERE v.kind = 'verify' AND p.repo_key = $1
    ORDER BY v.created_at DESC, v.id DESC LIMIT ${String(HEALTH_RUNS)})`;

/** Per test the median duration (rounded up) and the runs it is in; the slowest medians first. */
const SLOWEST_SQL = `WITH ${RUNS_CTE}
  SELECT t.check_id, left(t.name, ${String(HEALTH_NAME_MAX)}) AS name,
    ceil(percentile_cont(0.5) WITHIN GROUP (ORDER BY t.duration_ms))::int AS median_ms,
    count(DISTINCT t.run_id)::int AS runs
  FROM runs r JOIN runtime.verify_test t ON t.run_id = r.id WHERE t.duration_ms IS NOT NULL
  GROUP BY t.check_id, t.name ORDER BY median_ms DESC, t.check_id, t.name
  LIMIT ${String(HEALTH_TESTS)}`;

/**
 * A test is flaky in a run when it failed there and passed in another run of the same commit. A
 * failed and a passed row of one run (the same name in two files) are not that: with a failed and
 * a passed row present, two distinct runs mean some failed run differs from some passed run.
 * runtime.verify_test has no attempt column and runtime.plan_verify_finish stores only the tests
 * of the last attempt of a check, so "failed on a first attempt of a run whose result is flaky"
 * can never be seen in stored rows: only this same-commit half is computed.
 */
const FLAKY_TESTS_SQL = `WITH ${RUNS_CTE},
  t AS (SELECT r.id AS run_id, r.commit_sha, x.check_id, x.name, x.outcome
    FROM runs r JOIN runtime.verify_test x ON x.run_id = r.id
    WHERE r.commit_sha IS NOT NULL AND x.outcome IN ('passed', 'failed')),
  split AS (SELECT check_id, name, commit_sha FROM t GROUP BY check_id, name, commit_sha
    HAVING bool_or(outcome = 'failed') AND bool_or(outcome = 'passed')
      AND count(DISTINCT run_id) >= 2)
  SELECT t.check_id, left(t.name, ${String(HEALTH_NAME_MAX)}) AS name,
    count(DISTINCT t.run_id) FILTER (WHERE t.outcome = 'failed')::int AS flaky_runs,
    count(DISTINCT t.run_id)::int AS runs
  FROM t JOIN split s USING (check_id, name, commit_sha)
  GROUP BY t.check_id, t.name ORDER BY flaky_runs DESC, t.check_id, t.name
  LIMIT ${String(HEALTH_TESTS)}`;

/** Per check the results marked flaky and the runs it is in; only checks with a flaky result. */
const FLAKY_CHECKS_SQL = `WITH ${RUNS_CTE}
  SELECT x.check_id, count(*) FILTER (WHERE x.flaky)::int AS flaky_runs,
    count(DISTINCT x.run_id)::int AS runs
  FROM runs r JOIN runtime.verify_result x ON x.run_id = r.id
  GROUP BY x.check_id HAVING bool_or(x.flaky) ORDER BY flaky_runs DESC, x.check_id
  LIMIT ${String(HEALTH_CHECKS)}`;

/**
 * $1 repository key, $2 plan id. Per non-setup check its newest first-attempt passes that ran the
 * approved full command (n = 1 is the newest); an affected run keeps another command text and is
 * left out. Every row carries the plan's agent, which owns the budget setting.
 */
const DURATIONS_SQL = `WITH ${RUNS_CTE},
  d AS (SELECT x.check_id, x.duration_ms,
      row_number() OVER (PARTITION BY x.check_id ORDER BY r.created_at DESC, r.id DESC) AS n
    FROM runs r JOIN runtime.verify_result x ON x.run_id = r.id AND x.attempt = 1 AND x.ran
      AND NOT x.timed_out AND x.exit_code = 0 AND NOT x.script_changed
      AND x.duration_ms IS NOT NULL
    JOIN runtime.repo_check c ON c.user_id = x.user_id AND c.repo_key = $1
      AND c.id = x.check_id AND c.command = x.command AND c.tier <> 'setup')
  SELECT d.check_id, d.n::int AS n, d.duration_ms,
    (SELECT p.agent_id FROM runtime.plan p WHERE p.id = $2) AS agent_id
  FROM d WHERE d.n <= ${String(BUDGET_ROWS)} ORDER BY d.check_id, d.n
  LIMIT ${String((CHECKS_MAX_SETUP + CHECKS_MAX_OTHER) * BUDGET_ROWS)}`;

type Row = Record<string, unknown>;
type Lists = Extract<PlanCheckHealth, { state: 'ok' }>;

/** A test row with its name cut to HEALTH_NAME_MAX characters. */
function named(r: Row): Row {
  return { ...r, name: String(r['name']).slice(0, HEALTH_NAME_MAX) };
}

/** The checks over budget: the newest duration against the budget of the ones before it. */
function overBudget(rows: Row[], percent: number): Lists['over_budget'] {
  const byCheck = new Map<string, number[]>();
  for (const r of rows) {
    const id = r['check_id'] as string;
    byCheck.set(id, [...(byCheck.get(id) ?? []), r['duration_ms'] as number]);
  }
  const over: Lists['over_budget'] = [];
  for (const [check_id, [last, ...before]] of byCheck) {
    const budget = checkBudget(before, percent);
    if (last === undefined || budget === null || last <= budget.budgetMs) continue;
    over.push({
      check_id,
      last_ms: last,
      median_ms: budget.medianMs,
      budget_ms: Math.ceil(budget.budgetMs),
    });
  }
  return over.slice(0, HEALTH_CHECKS);
}

/** The user's budget share for the plan's agent and repository. */
async function budgetPercent(c: pg.ClientBase, agent: unknown, repoKey: string): Promise<number> {
  const { values } = await readDevSettings(c, typeof agent === 'string' ? agent : null, repoKey);
  const value = values[BUDGET_KEY]?.value;
  return typeof value === 'number' ? value : NO_PERCENT;
}

/**
 * The health of the checks of the plan's repository.
 * @param c - a client inside the caller's user context.
 * @param plan - the plan's id and repository key; the key is never taken from a request.
 * @returns state 'ok' with the lists (empty for a repository without runs).
 * @throws what a query threw; the caller decides what a failed read means.
 */
export async function loadCheckHealth(
  c: pg.ClientBase,
  plan: PlanChecksKey,
): Promise<PlanCheckHealth> {
  const rows = async (sql: string, params: unknown[]): Promise<Row[]> =>
    (await c.query<Row>(sql, params)).rows;
  const key = [plan.repo_key];
  const slowest = await rows(SLOWEST_SQL, key);
  const flakyTests = await rows(FLAKY_TESTS_SQL, key);
  const flakyChecks = await rows(FLAKY_CHECKS_SQL, key);
  const durations = await rows(DURATIONS_SQL, [plan.repo_key, plan.id]);
  const percent =
    durations.length === 0
      ? NO_PERCENT
      : await budgetPercent(c, durations[0]?.['agent_id'], plan.repo_key);
  return {
    state: 'ok',
    slowest_tests: slowest.slice(0, HEALTH_TESTS).map(named) as Lists['slowest_tests'],
    flaky_tests: flakyTests.slice(0, HEALTH_TESTS).map(named) as Lists['flaky_tests'],
    flaky_checks: flakyChecks.slice(0, HEALTH_CHECKS) as Lists['flaky_checks'],
    over_budget: overBudget(durations, percent),
  };
}
