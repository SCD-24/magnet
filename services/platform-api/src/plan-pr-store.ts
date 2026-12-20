import type { PlanPrView } from '@magnet/api-contract/plan-view';
import type pg from 'pg';

export interface PlanPrKey {
  id: string;
  pr_url: string | null;
}

const PR_SQL = `SELECT p.pr_state, p.ci_state, p.pr_head_sha, p.pr_summary, p.pr_checked_at,
    r.id IS NOT NULL AS has_routine, r.enabled, r.ends_at
  FROM runtime.plan p
  LEFT JOIN scheduling.routine r ON r.plan_id = p.id
  WHERE p.id = $1`;

type Row = Record<string, unknown>;

function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function toPr(r: Row): PlanPrView {
  return {
    state: (r['pr_state'] as PlanPrView['state']) ?? null,
    ci_state: (r['ci_state'] as PlanPrView['ci_state']) ?? null,
    head_sha: (r['pr_head_sha'] as string | null) ?? null,
    summary: (r['pr_summary'] as string | null) ?? '',
    checked_at: isoOrNull(r['pr_checked_at']),
    follow_up:
      r['has_routine'] === true
        ? { enabled: r['enabled'] === true, ends_at: isoOrNull(r['ends_at']) }
        : null,
  };
}

export async function loadPlanPr<T extends PlanPrKey>(
  c: pg.ClientBase,
  plan: T,
): Promise<T & { pr: PlanPrView | null }> {
  if (plan.pr_url === null) return { ...plan, pr: null };
  const stored = (await c.query<Row>(PR_SQL, [plan.id])).rows[0];
  return { ...plan, pr: stored === undefined ? null : toPr(stored) };
}
