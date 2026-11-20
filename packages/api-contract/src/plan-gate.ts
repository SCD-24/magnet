/**
 * The ship gate vocabulary: the clause ids, the states a computed gate holds, the dev roles and
 * the pull-request approval values. plan.ts re-exports it; the Plan view's gate shapes are built
 * on it in plan-view-gate.ts.
 */

/** The clauses the ship gate checks, in the order it lists them. */
export const GATE_CLAUSE_IDS = [
  'tasks',
  'checks',
  'review',
  'findings',
  'secrets',
  'base',
  'approval',
  'check_files',
] as const;
export type GateClauseId = (typeof GATE_CLAUSE_IDS)[number];

/** The states a computed gate holds. */
export const GATE_STATES = ['passed', 'failed', 'needs_ack'] as const;
export type GateState = (typeof GATE_STATES)[number];

/** The states the Plan view shows: a stored pass of a plan no longer ready to ship is stale. */
export const GATE_VIEW_STATES = [...GATE_STATES, 'stale'] as const;
export type GateViewState = (typeof GATE_VIEW_STATES)[number];

/** The dev roles that open or merge a pull request. */
export const DEV_ROLES = ['open_pr', 'merge_pr'] as const;
export type DevRole = (typeof DEV_ROLES)[number];

/** The values a pull-request approval setting takes. */
export const PR_APPROVAL_VALUES = ['ask', 'auto'] as const;
export type PrApprovalValue = (typeof PR_APPROVAL_VALUES)[number];
