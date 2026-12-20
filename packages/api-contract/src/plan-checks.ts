import type { PlanCheckTier } from './plan.js';

export const CHECK_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const CHECK_COMMAND_MAX = 1000;
export const CHECK_BINDING_HELP =
  "The hash binds the text of the first command's script, not what that script calls or loads. A command that resolves to no script is unbound: it is approved by its command text only.";
export const CHECK_SCRIPT_MAX = 16384;
export const CHECK_PATHS_MAX = 32;
export const CHECK_PATH_MAX = 300;
export const CHECK_TIMEOUT_MAX_S = 7200;
export const CHECK_DEFAULT_TIMEOUT_S: Readonly<Record<PlanCheckTier, number>> = {
  setup: 900,
  fast: 600,
  slow: 3600,
};
export const CHECKS_MAX_SETUP = 1;
export const CHECKS_MAX_OTHER = 15;
export const CHECK_PROPOSALS_MAX = 32;

export const VERIFY_RUN_KINDS = ['verify', 'resolve', 'gate'] as const;
export type VerifyRunKind = (typeof VERIFY_RUN_KINDS)[number];
export const VERIFY_RUN_STATES = ['requested', 'running', 'passed', 'failed', 'lost'] as const;
export type VerifyRunState = (typeof VERIFY_RUN_STATES)[number];
export const VERIFY_TESTS_MAX = 2000;
export const REPO_PATH_MAX = 1024;
export const CHECK_TIMEOUT_SUM_MAX_S = 6000;
export const VERIFY_RUNS_KEPT = 20;
export const VERIFY_RUN_STALE_HOURS = 8;

export const BUDGET_SAMPLES = 10;
export const BUDGET_MIN_SAMPLES = 3;
export const BUDGET_FLOOR_MS = 5000;
const BUDGET_PERCENT_MIN = 10;
const BUDGET_PERCENT_MAX = 500;
const BUDGET_PERCENT_DEFAULT = 50;
const PERCENT = 100;
const HALF = 2;

const REPO_PATH_PREFIX = '~/';
const REPO_PATH_FORBIDDEN = /[\\\s\p{Cc}:,]/u;

export function isRepoPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith(REPO_PATH_PREFIX)) return false;
  if (new TextEncoder().encode(value).length > REPO_PATH_MAX) return false;
  if (REPO_PATH_FORBIDDEN.test(value)) return false;
  const segments = value.slice(REPO_PATH_PREFIX.length).split('/');
  return segments.every((s) => s !== '' && s !== '.' && s !== '..');
}

export function checkBudget(
  durationsMs: readonly number[],
  percent: number,
): { medianMs: number; budgetMs: number } | null {
  const sorted = durationsMs.slice(0, BUDGET_SAMPLES).sort((a, b) => a - b);
  if (sorted.length < BUDGET_MIN_SAMPLES) return null;
  const mid = Math.floor(sorted.length / HALF);
  const medianMs =
    sorted.length % HALF === 1 ? sorted[mid]! : Math.ceil((sorted[mid - 1]! + sorted[mid]!) / HALF);
  const share =
    percent >= BUDGET_PERCENT_MIN && percent <= BUDGET_PERCENT_MAX
      ? percent
      : BUDGET_PERCENT_DEFAULT;
  const budgetMs = Math.max(medianMs * (1 + share / PERCENT), medianMs + BUDGET_FLOOR_MS);
  return { medianMs, budgetMs };
}
