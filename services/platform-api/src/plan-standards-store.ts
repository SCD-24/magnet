/**
 * The standards part of the Plan detail: one call of `runtime.plan_standards_view` (migration
 * 0217) in the caller's user context. The login inherits platform_api_plans, which holds the
 * EXECUTE grant, so no role switch is needed. The merge of the user's, the agent's and the repo's
 * documents happens in SQL only; this file reshapes the one answer.
 */
import type { MergedStandards } from '@magnet/api-contract/dev-standards';
import type { PlanDetail } from '@magnet/api-contract/plan-view';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';

/** The standards part of a Plan detail: the merged set and the state of the repo's document. */
export type PlanStandardsView = NonNullable<PlanDetail['standards']>;

const VIEW_SQL = 'SELECT runtime.plan_standards_view($1) AS r';

/** The answer of the function: the merged set with the repo part beside the rules. */
type ViewAnswer = Partial<MergedStandards> & { repo?: PlanStandardsView['repo'] };

/** The function's answer as the Plan view has it: `merged` without the repo part. */
function toView(answer: ViewAnswer): PlanStandardsView {
  const { groups, notes, rules, repo } = answer;
  const merged = { groups: groups ?? {}, notes: notes ?? {}, rules: rules ?? {} };
  return { merged, repo: repo ?? null };
}

/**
 * The standards of the caller's plan: the merged set and the state of the repository's document.
 * @param pool - main pool.
 * @param userId - authenticated caller.
 * @param planId - the plan's ULID.
 * @returns the view, or null when the plan is not the caller's (the function answers NULL).
 */
export function loadPlanStandards(
  pool: pg.Pool,
  userId: string,
  planId: string,
): Promise<PlanStandardsView | null> {
  return withUserContext(pool, userId, async (c) => {
    const row = (await c.query<{ r: ViewAnswer | null }>(VIEW_SQL, [planId])).rows[0];
    return row?.r === null || row?.r === undefined ? null : toView(row.r);
  });
}
