/**
 * The checks part of the Plan view: the approved checks of a repository, the proposals that wait
 * for the user, the verify runs and the bodies the user decides them with. plan-view.ts builds the
 * plan detail on these and re-exports them. The limits come from plan-checks.ts.
 */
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

/** Most verify runs one plan detail holds. */
export const PLAN_VIEW_MAX_RUNS = 10;
/** Most characters of a check's output one result shows. */
export const VERIFY_VIEW_OUTPUT_MAX = 4000;

const Hash = z.string().regex(/^[0-9a-f]{64}$/);
const Tier = z.enum(PLAN_CHECK_TIERS);
const Command = z.string().min(1).max(CHECK_COMMAND_MAX);
const ScriptText = z.string().max(CHECK_SCRIPT_MAX);
const Path = z.string().max(CHECK_PATH_MAX);
const Paths = z.array(Path.min(1)).max(CHECK_PATHS_MAX);
const TimeoutS = z.number().int().min(1).max(CHECK_TIMEOUT_MAX_S);

/**
 * An approved check of a repository. A check with `script_bound` false is unbound: it names no
 * script, its script_text is '' and script_sha256 is the hash of the empty text, and it is
 * approved by its command text only (see CHECK_BINDING_HELP of './plan-checks.js').
 */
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
/** Inferred type of {@link RepoCheckView}. */
export type RepoCheckView = z.infer<typeof RepoCheckView>;

/** The approved check a proposal would replace, as it stands. */
const PreviousCheckView = z.object({
  tier: Tier,
  command: Command,
  script_text: ScriptText,
  script_bound: z.boolean(),
});

/**
 * A check the agent proposed and the user has not decided. `previous` is the approved check this
 * proposal would replace, null when `replaces` is false. A proposal with `script_bound` false is
 * unbound and approved by its command text only (see CHECK_BINDING_HELP of './plan-checks.js').
 */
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
/** Inferred type of {@link CheckProposalView}. */
export type CheckProposalView = z.infer<typeof CheckProposalView>;

/** One run of one check within a verify run. Its output is untrusted repository data. */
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
/** Inferred type of {@link VerifyResultView}. */
export type VerifyResultView = z.infer<typeof VerifyResultView>;

/** One verify run of a plan with its results. */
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
/** Inferred type of {@link VerifyRunView}. */
export type VerifyRunView = z.infer<typeof VerifyRunView>;

const HEALTH_NAME_MAX = 300;
const HEALTH_TESTS_MAX = 10;
const HEALTH_CHECKS_MAX = 16;
const Count = z.number().int().min(0);

/**
 * How the checks of a repository have been running: the slowest and the flaky tests, the flaky
 * checks and the checks over their budget. `unavailable` carries no lists.
 */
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
/** Inferred type of {@link PlanCheckHealth}. */
export type PlanCheckHealth = z.infer<typeof PlanCheckHealth>;

/** The checks of a plan's repository: approved, pending and the newest verify runs. */
export const PlanChecksView = z.object({
  repo_key: z.string(),
  no_checks: z.boolean(),
  approved: z.array(RepoCheckView).max(CHECKS_MAX_SETUP + CHECKS_MAX_OTHER),
  pending: z.array(CheckProposalView).max(CHECK_PROPOSALS_MAX),
  runs: z.array(VerifyRunView).max(PLAN_VIEW_MAX_RUNS),
  health: PlanCheckHealth.optional(),
});
/** Inferred type of {@link PlanChecksView}. */
export type PlanChecksView = z.infer<typeof PlanChecksView>;

/** Body that approves and rejects proposals by hash; no hash is in both lists. */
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
/** Inferred type of {@link DecideChecksBody}. */
export type DecideChecksBody = z.infer<typeof DecideChecksBody>;

/** Body that changes `enabled` or `paths` of an approved check; at least one key. */
export const SetCheckBody = z
  .object({ enabled: z.boolean().optional(), paths: Paths.optional() })
  .strict()
  .refine((body) => body.enabled !== undefined || body.paths !== undefined, {
    error: 'name enabled or paths',
  });
/** Inferred type of {@link SetCheckBody}. */
export type SetCheckBody = z.infer<typeof SetCheckBody>;

/** Body that says whether the repository has no checks. */
export const SetRepoChecksBody = z.object({ no_checks: z.boolean() }).strict();
/** Inferred type of {@link SetRepoChecksBody}. */
export type SetRepoChecksBody = z.infer<typeof SetRepoChecksBody>;

/** Error codes the checks routes answer with. */
export const CHECK_USER_ERROR_CODES = [
  'plan_not_found',
  'check_unknown',
  'check_invalid',
  'check_cap',
] as const;
export type CheckUserErrorCode = (typeof CHECK_USER_ERROR_CODES)[number];
