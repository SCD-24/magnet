import { checkBudget } from '@magnet/api-contract/plan';
import type pg from 'pg';
import type { ApprovedCheck, PlanRunRow } from './plan-run-store.js';

const MS_PER_SECOND = 1000;
/** How many of a check's newest passing results the query keeps; the budget uses these. */
const SAMPLES = 10;

/** A check's usual duration and the time it may take, in milliseconds. */
export interface Budget {
  medianMs: number;
  budgetMs: number;
}

/*
 * The first-attempt passes of the given checks of one repository, per check newest first, of
 * results that ran the check's approved full command. A result records the approved text of the
 * command it ran, so an affected run (its own command text) never matches. The user is the one
 * of the client's transaction (row-level security).
 */
const RECENT_DURATIONS = `
SELECT t.check_id, t.duration_ms
  FROM (
    SELECT r.check_id, r.duration_ms,
           row_number() OVER (
             PARTITION BY r.check_id ORDER BY v.created_at DESC, r.run_id DESC
           ) AS n
      FROM runtime.verify_result r
      JOIN runtime.verify_run v ON v.id = r.run_id
      JOIN runtime.plan p ON p.id = v.plan_id
      JOIN runtime.repo_check c
        ON c.repo_key = p.repo_key AND c.id = r.check_id AND c.command = r.command
     WHERE p.repo_key = $1
       AND r.check_id = ANY($2::text[])
       AND v.kind = 'verify'
       AND r.attempt = 1 AND r.ran AND NOT r.timed_out AND NOT r.script_changed
       AND r.exit_code = 0 AND r.duration_ms IS NOT NULL
  ) t
 WHERE t.n <= $3
 ORDER BY t.check_id, t.n`;

/**
 * The durations of the newest passing first-attempt results of each check that ran its approved
 * full command, in one query.
 * @param c - a client inside the user's withUserContext (app.user_id set).
 * @param repoKey - the repository key of the plan.
 * @param checkIds - the check ids to read.
 * @returns the durations in milliseconds per check id, newest first; a check without any is absent.
 */
export async function recentDurations(
  c: pg.PoolClient,
  repoKey: string,
  checkIds: readonly string[],
): Promise<Map<string, number[]>> {
  const res = await c.query<{ check_id: string; duration_ms: number }>(RECENT_DURATIONS, [
    repoKey,
    checkIds,
    SAMPLES,
  ]);
  const byCheck = new Map<string, number[]>();
  for (const row of res.rows) {
    byCheck.set(row.check_id, [...(byCheck.get(row.check_id) ?? []), row.duration_ms]);
  }
  return byCheck;
}

/**
 * The time budget of every non-setup check of a run that has enough history.
 * @param c - a client inside the user's withUserContext (app.user_id set).
 * @param run - the run; its plan's repository key names the history.
 * @param checks - the checks the run will start.
 * @param percent - the user's check_budget_percent.
 * @returns the median and budget per check id; a check with fewer than 3 samples is absent.
 */
export async function loadBudgets(
  c: pg.PoolClient,
  run: Pick<PlanRunRow, 'plan'>,
  checks: readonly ApprovedCheck[],
  percent: number,
): Promise<Map<string, Budget>> {
  const ids = checks.filter((k) => k.tier !== 'setup').map((k) => k.id);
  const budgets = new Map<string, Budget>();
  if (ids.length === 0) return budgets;
  for (const [id, durations] of await recentDurations(c, run.plan.repoKey, ids)) {
    const budget = checkBudget(durations, percent);
    if (budget !== null) budgets.set(id, budget);
  }
  return budgets;
}

/**
 * The timeout a check gets under check_budget `fail`: its budget in whole seconds, never above the
 * approved timeout and at least 1 s.
 * @param approvedTimeoutS - the approved timeout in seconds.
 * @param budgetMs - the check's budget in milliseconds.
 */
export function budgetTimeoutS(approvedTimeoutS: number, budgetMs: number): number {
  return Math.max(1, Math.min(approvedTimeoutS, Math.ceil(budgetMs / MS_PER_SECOND)));
}

/**
 * Whether a result took longer than its budget.
 * @param result - the result's duration in milliseconds (null when none was reported).
 * @param budget - the check's budget.
 */
export function overBudget(result: { durationMs: number | null }, budget: Budget): boolean {
  return result.durationMs !== null && result.durationMs > budget.budgetMs;
}
