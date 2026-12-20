export const PLAN_PR_STATES = ['open', 'merged', 'closed'] as const;
export type PlanPrState = (typeof PLAN_PR_STATES)[number];

export const PLAN_CI_STATES = ['pending', 'passed', 'failed', 'none'] as const;
export type PlanCiState = (typeof PLAN_CI_STATES)[number];

export const PLAN_PR_SUMMARY_MAX = 2000;
export const FOLLOW_UP_DAYS_DEFAULT = 7;
export const FOLLOW_UP_DAYS_MAX = 30;
export const FOLLOW_UP_EVERY_MINUTES = 30;
