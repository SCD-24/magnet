/**
 * The post-pull-request vocabulary: the states of a pull request and of its checks, the longest
 * summary the lead reports and the follow-up routine's limits. plan.ts re-exports it; the Plan
 * view's pull-request shapes are built on it in plan-view-pr.ts.
 */

/** The states a pull request holds. */
export const PLAN_PR_STATES = ['open', 'merged', 'closed'] as const;
export type PlanPrState = (typeof PLAN_PR_STATES)[number];

/** The states the checks of a pull request hold; 'none' = the pull request has no checks. */
export const PLAN_CI_STATES = ['pending', 'passed', 'failed', 'none'] as const;
export type PlanCiState = (typeof PLAN_CI_STATES)[number];

/** Longest pull-request summary the lead reports. */
export const PLAN_PR_SUMMARY_MAX = 2000;
/** Days a follow-up lasts when the user sets none. */
export const FOLLOW_UP_DAYS_DEFAULT = 7;
/** Most days a follow-up may last. */
export const FOLLOW_UP_DAYS_MAX = 30;
/** Minutes between two runs of the follow-up routine. */
export const FOLLOW_UP_EVERY_MINUTES = 30;
