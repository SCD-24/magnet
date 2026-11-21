import type { PlanCheckHealth, PlanDetail } from '@magnet/api-contract/plan-view';
import { FIXED_TIME } from './ids.js';
import { OPEN_PLAN_ID, planOf } from './plans.js';

/** What POST /__mock/plans may add to the seeded plans beside `plans: 'seeded'`. */
export interface PlanDevSeeds {
  /** 'pending': the open plan's repository standards file waits, loosening one value. */
  standards?: 'pending';
  /** 'listed': the open plan's checks carry a health with a row in each of its four lists. */
  health?: 'listed';
}

/** The body of POST /__mock/plans, as far as the seeds go. */
export interface PlansBody extends PlanDevSeeds {
  plans: 'seeded' | 'none';
}

const SHA_LENGTH = 64;
const FILE_SHA = 'e'.repeat(SHA_LENGTH);
const USER_FILE_LINES = 400;
const REPO_FILE_LINES = 800;
const MS_SECOND = 1000;
const SLOW_TEST_MS = 8200;
const LAST_RUN_SECONDS = 270;
const USUAL_RUN_SECONDS = 150;
const BUDGET_SECONDS = 225;
const LAST_RUN_MS = LAST_RUN_SECONDS * MS_SECOND;
const USUAL_RUN_MS = USUAL_RUN_SECONDS * MS_SECOND;
const BUDGET_MS = BUDGET_SECONDS * MS_SECOND;

/** The seeded plan's standards: the user's file limit is set, the repository's file asks for more. */
function pendingStandards(): NonNullable<PlanDetail['standards']> {
  return {
    merged: {
      groups: { coding: { max_file_lines: { value: USER_FILE_LINES, source: 'user' } } },
      notes: {},
      rules: { maxFileLines: USER_FILE_LINES },
    },
    repo: {
      sha256: FILE_SHA,
      state: 'pending',
      loosens: [
        {
          group: 'coding',
          key: 'max_file_lines',
          user_value: USER_FILE_LINES,
          repo_value: REPO_FILE_LINES,
        },
      ],
      updated_at: FIXED_TIME,
    },
  };
}

/** A health with one slowest test, one flaky test, one flaky check and one check over budget. */
function listedHealth(): PlanCheckHealth {
  return {
    state: 'ok',
    slowest_tests: [
      {
        check_id: 'unit',
        name: 'reports exports the shown rows as CSV',
        median_ms: SLOW_TEST_MS,
        runs: 12,
      },
    ],
    flaky_tests: [
      { check_id: 'unit', name: 'reports keeps the sort order', flaky_runs: 3, runs: 14 },
    ],
    flaky_checks: [{ check_id: 'unit', flaky_runs: 2, runs: 9 }],
    over_budget: [
      {
        check_id: 'types',
        last_ms: LAST_RUN_MS,
        median_ms: USUAL_RUN_MS,
        budget_ms: BUDGET_MS,
      },
    ],
  };
}

/**
 * Parses the body of POST /__mock/plans.
 * @param raw - the parsed JSON, or undefined when the body was not JSON.
 * @returns the body, or undefined when it is not valid: a seed other than the known words, or a
 * seed beside `plans: 'none'`.
 */
export function parsePlansBody(raw: unknown): PlansBody | undefined {
  const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const { plans, standards, health } = body;
  if (plans !== 'seeded' && plans !== 'none') return undefined;
  if (standards !== undefined && standards !== 'pending') return undefined;
  if (health !== undefined && health !== 'listed') return undefined;
  if (plans === 'none' && (standards !== undefined || health !== undefined)) return undefined;
  return { plans, ...(standards ? { standards } : {}), ...(health ? { health } : {}) };
}

/**
 * Adds the requested development seeds to the seeded open plan.
 * @param seeds - which seeds to add.
 */
export function seedPlanDevelopment(seeds: PlanDevSeeds): void {
  const plan = planOf(OPEN_PLAN_ID);
  if (!plan) return;
  if (seeds.standards === 'pending') plan.standards = pendingStandards();
  if (seeds.health === 'listed' && plan.check_setup) plan.check_setup.health = listedHealth();
}
