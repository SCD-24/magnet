/**
 * The pull-request part of a plan detail: what the lead last reported of the plan's pull request
 * and the follow-up routine of the plan, read as stored. The read runs on a client inside the
 * caller's user context (the platform-api login holds platform_api_reader with SELECT on
 * scheduling.routine under tenant RLS). `pr_summary` is the lead's words, so it is returned as
 * stored text and never as markup. Parameterised SQL only.
 */
import type { PlanPrView } from '@magnet/api-contract/plan-view';
import type pg from 'pg';

/** The plan fields {@link loadPlanPr} reads. */
export interface PlanPrKey {
  id: string;
  pr_url: string | null;
}

/** $1 plan: the five post-pull-request columns and the plan's routine, when it has one. */
const PR_SQL = `SELECT p.pr_state, p.ci_state, p.pr_head_sha, p.pr_summary, p.pr_checked_at,
    r.id IS NOT NULL AS has_routine, r.enabled, r.ends_at
  FROM runtime.plan p
  LEFT JOIN scheduling.routine r ON r.plan_id = p.id
  WHERE p.id = $1`;

type Row = Record<string, unknown>;

/** A timestamp as an ISO string, or null. */
function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

/** The row as the view has it; `follow_up` is the routine as stored, null without one. */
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

/**
 * The pull request of one plan.
 * @param c - a client inside the caller's user context.
 * @param plan - a plan row with its id and pull-request URL.
 * @returns the row with `pr`: null for a plan without a pull-request URL (and for a plan the caller cannot
 *   read), else the stored state with the follow-up of the plan's routine. A routine's `enabled`
 *   is not changed when it ends; the client derives "ended" from `ends_at`.
 */
export async function loadPlanPr<T extends PlanPrKey>(
  c: pg.ClientBase,
  plan: T,
): Promise<T & { pr: PlanPrView | null }> {
  if (plan.pr_url === null) return { ...plan, pr: null };
  const stored = (await c.query<Row>(PR_SQL, [plan.id])).rows[0];
  return { ...plan, pr: stored === undefined ? null : toPr(stored) };
}
