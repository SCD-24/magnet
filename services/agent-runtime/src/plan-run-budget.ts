import { checkBudget } from '@magnet/api-contract/plan';
import type pg from 'pg';
import type { ApprovedCheck, PlanRunRow } from './plan-run-store.js';

const MS_PER_SECOND = 1000;
const SAMPLES = 10;

export interface Budget {
  medianMs: number;
  budgetMs: number;
}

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

export function budgetTimeoutS(approvedTimeoutS: number, budgetMs: number): number {
  return Math.max(1, Math.min(approvedTimeoutS, Math.ceil(budgetMs / MS_PER_SECOND)));
}

export function overBudget(result: { durationMs: number | null }, budget: Budget): boolean {
  return result.durationMs !== null && result.durationMs > budget.budgetMs;
}
