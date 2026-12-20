import type { MergedStandards } from '@magnet/api-contract/dev-standards';
import type { PlanDetail } from '@magnet/api-contract/plan-view';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';

export type PlanStandardsView = NonNullable<PlanDetail['standards']>;

const VIEW_SQL = 'SELECT runtime.plan_standards_view($1) AS r';

type ViewAnswer = Partial<MergedStandards> & { repo?: PlanStandardsView['repo'] };

function toView(answer: ViewAnswer): PlanStandardsView {
  const { groups, notes, rules, repo } = answer;
  const merged = { groups: groups ?? {}, notes: notes ?? {}, rules: rules ?? {} };
  return { merged, repo: repo ?? null };
}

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
