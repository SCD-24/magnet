import { z } from 'zod';
import { PLAN_CHECK_TIERS } from './plan.js';
import {
  CHECK_COMMAND_MAX,
  CHECK_PATH_MAX,
  CHECK_PATHS_MAX,
  CHECK_PROPOSALS_MAX,
  CHECK_SCRIPT_MAX,
  CHECK_TIMEOUT_MAX_S,
  CHECKS_MAX_OTHER,
  CHECKS_MAX_SETUP,
  VERIFY_RUN_KINDS,
  VERIFY_RUN_STATES,
} from './plan-checks.js';

export const PLAN_VIEW_MAX_RUNS = 10;
export const VERIFY_VIEW_OUTPUT_MAX = 4000;

const Hash = z.string().regex(/^[0-9a-f]{64}$/);
const Tier = z.enum(PLAN_CHECK_TIERS);
const Command = z.string().min(1).max(CHECK_COMMAND_MAX);
const ScriptText = z.string().max(CHECK_SCRIPT_MAX);
const Path = z.string().max(CHECK_PATH_MAX);
const Paths = z.array(Path.min(1)).max(CHECK_PATHS_MAX);
const TimeoutS = z.number().int().min(1).max(CHECK_TIMEOUT_MAX_S);

export const RepoCheckView = z.object({
  id: z.string(),
  tier: Tier,
  command: Command,
  script_text: ScriptText,
  script_sha256: Hash,
  approval_hash: Hash,
  paths: Paths,
  affected_command: Command.nullable(),
  report_path: Path.nullable(),
  timeout_s: TimeoutS,
  enabled: z.boolean(),
  approved_at: z.string(),
  script_bound: z.boolean(),
});
export type RepoCheckView = z.infer<typeof RepoCheckView>;

const PreviousCheckView = z.object({
  tier: Tier,
  command: Command,
  script_text: ScriptText,
  script_bound: z.boolean(),
});

export const CheckProposalView = z
  .object({
    check_id: z.string(),
    approval_hash: Hash,
    tier: Tier,
    command: Command,
    script_text: ScriptText,
    paths: Paths,
    affected_command: Command.nullable(),
    report_path: Path.nullable(),
    timeout_s: TimeoutS,
    source: z.enum(['proposed', 'changed']),
    replaces: z.boolean(),
    previous: PreviousCheckView.nullable(),
    script_bound: z.boolean(),
    proposed_at: z.string(),
  })
  .refine((proposal) => proposal.replaces === (proposal.previous !== null), {
    error: 'previous must be set exactly when replaces is true',
  });
export type CheckProposalView = z.infer<typeof CheckProposalView>;

export const VerifyResultView = z.object({
  check_id: z.string(),
  attempt: z.number().int(),
  tier: Tier,
  command: Command,
  exit_code: z.number().int().nullable(),
  duration_ms: z.number().int().min(0),
  timed_out: z.boolean(),
  ran: z.boolean(),
  flaky: z.boolean(),
  script_changed: z.boolean(),
  output_tail: z.string().max(VERIFY_VIEW_OUTPUT_MAX),
});
export type VerifyResultView = z.infer<typeof VerifyResultView>;

export const VerifyRunView = z.object({
  id: z.string(),
  kind: z.enum(VERIFY_RUN_KINDS),
  scope: z.enum(['wave', 'plan']).nullable(),
  wave: z.number().int().nullable(),
  commit_sha: z.string().nullable(),
  state: z.enum(VERIFY_RUN_STATES),
  error: z.string().nullable(),
  created_at: z.string(),
  finished_at: z.string().nullable(),
  results: z.array(VerifyResultView),
});
export type VerifyRunView = z.infer<typeof VerifyRunView>;

const HEALTH_NAME_MAX = 300;
const HEALTH_TESTS_MAX = 10;
const HEALTH_CHECKS_MAX = 16;
const Count = z.number().int().min(0);

export const PlanCheckHealth = z.discriminatedUnion('state', [
  z
    .object({
      state: z.literal('ok'),
      slowest_tests: z
        .array(
          z.object({
            check_id: z.string(),
            name: z.string().max(HEALTH_NAME_MAX),
            median_ms: Count,
            runs: Count,
          }),
        )
        .max(HEALTH_TESTS_MAX),
      flaky_tests: z
        .array(
          z.object({
            check_id: z.string(),
            name: z.string().max(HEALTH_NAME_MAX),
            flaky_runs: Count,
            runs: Count,
          }),
        )
        .max(HEALTH_TESTS_MAX),
      flaky_checks: z
        .array(z.object({ check_id: z.string(), flaky_runs: Count, runs: Count }))
        .max(HEALTH_CHECKS_MAX),
      over_budget: z
        .array(
          z.object({ check_id: z.string(), last_ms: Count, median_ms: Count, budget_ms: Count }),
        )
        .max(HEALTH_CHECKS_MAX),
    })
    .strict(),
  z.object({ state: z.literal('unavailable') }).strict(),
]);
export type PlanCheckHealth = z.infer<typeof PlanCheckHealth>;

export const PlanChecksView = z.object({
  repo_key: z.string(),
  no_checks: z.boolean(),
  approved: z.array(RepoCheckView).max(CHECKS_MAX_SETUP + CHECKS_MAX_OTHER),
  pending: z.array(CheckProposalView).max(CHECK_PROPOSALS_MAX),
  runs: z.array(VerifyRunView).max(PLAN_VIEW_MAX_RUNS),
  health: PlanCheckHealth.optional(),
});
export type PlanChecksView = z.infer<typeof PlanChecksView>;

export const DecideChecksBody = z
  .object({
    approve: z.array(Hash).max(CHECK_PROPOSALS_MAX),
    reject: z.array(Hash).max(CHECK_PROPOSALS_MAX),
  })
  .strict()
  .refine((body) => body.approve.length + body.reject.length >= 1, {
    error: 'name at least one hash',
  })
  .refine((body) => body.approve.length + body.reject.length <= CHECK_PROPOSALS_MAX, {
    error: 'too many hashes',
  })
  .refine((body) => !body.approve.some((hash) => body.reject.includes(hash)), {
    error: 'a hash cannot be approved and rejected',
  });
export type DecideChecksBody = z.infer<typeof DecideChecksBody>;

export const SetCheckBody = z
  .object({ enabled: z.boolean().optional(), paths: Paths.optional() })
  .strict()
  .refine((body) => body.enabled !== undefined || body.paths !== undefined, {
    error: 'name enabled or paths',
  });
export type SetCheckBody = z.infer<typeof SetCheckBody>;

export const SetRepoChecksBody = z.object({ no_checks: z.boolean() }).strict();
export type SetRepoChecksBody = z.infer<typeof SetRepoChecksBody>;

export const CHECK_USER_ERROR_CODES = [
  'plan_not_found',
  'check_unknown',
  'check_invalid',
  'check_cap',
] as const;
export type CheckUserErrorCode = (typeof CHECK_USER_ERROR_CODES)[number];
