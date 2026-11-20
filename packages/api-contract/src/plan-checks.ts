/**
 * The check and verify-run vocabulary of the plan tool: the limits of an approved check, the
 * kinds and states of a verify run, the review limits, and the rule a repository path follows.
 * Plain constants and types; the schemas built on them live elsewhere.
 */
import type { PlanCheckTier } from './plan.js';

/** The form of a check id. */
export const CHECK_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** Max length of a check's command. */
export const CHECK_COMMAND_MAX = 1000;
/** What the approval hash does and does not cover; shown wherever a check is approved. */
export const CHECK_BINDING_HELP =
  "The hash binds the text of the first command's script, not what that script calls or loads. A command that resolves to no script is unbound: it is approved by its command text only.";
/** Max length of a check's script text. */
export const CHECK_SCRIPT_MAX = 16384;
/** Max number of paths on a check. */
export const CHECK_PATHS_MAX = 32;
/** Max length of one path on a check. */
export const CHECK_PATH_MAX = 300;
/** Max timeout of a check in seconds. */
export const CHECK_TIMEOUT_MAX_S = 7200;
/** Timeout of a check in seconds when it names none, per tier. */
export const CHECK_DEFAULT_TIMEOUT_S: Readonly<Record<PlanCheckTier, number>> = {
  setup: 900,
  fast: 600,
  slow: 3600,
};
/** Max setup checks per repository. */
export const CHECKS_MAX_SETUP = 1;
/** Max checks of the other tiers per repository. */
export const CHECKS_MAX_OTHER = 15;
/** Max pending check proposals per repository. */
export const CHECK_PROPOSALS_MAX = 32;

/** What a verify run is for. */
export const VERIFY_RUN_KINDS = ['verify', 'resolve', 'gate'] as const;
export type VerifyRunKind = (typeof VERIFY_RUN_KINDS)[number];
/** Where a verify run stands. */
export const VERIFY_RUN_STATES = ['requested', 'running', 'passed', 'failed', 'lost'] as const;
export type VerifyRunState = (typeof VERIFY_RUN_STATES)[number];
/** Max tests listed on one verify run. */
export const VERIFY_TESTS_MAX = 2000;
/** Max length in UTF-8 bytes of a repository path, the leading `~/` included. */
export const REPO_PATH_MAX = 1024;
/** Max sum in seconds of the timeouts of the checks one verify runs. */
export const CHECK_TIMEOUT_SUM_MAX_S = 6000;
/** How many verify runs are kept per plan. */
export const VERIFY_RUNS_KEPT = 20;
/** Hours after which an unfinished verify run counts as stale. */
export const VERIFY_RUN_STALE_HOURS = 8;

const REPO_PATH_PREFIX = '~/';
// A backslash, any whitespace, a control character, ":" or ",".
const REPO_PATH_FORBIDDEN = /[\\\s\p{Cc}:,]/u;

/**
 * Whether `value` is a repository path: `~/` then one or more segments joined by single `/`,
 * none empty, `.` or `..`, no backslash, whitespace, control character, `:` or `,`, at most 1024
 * bytes (UTF-8) in all.
 * @param value - the candidate path.
 * @returns true when the value is a string that follows the rule.
 */
export function isRepoPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith(REPO_PATH_PREFIX)) return false;
  if (new TextEncoder().encode(value).length > REPO_PATH_MAX) return false;
  if (REPO_PATH_FORBIDDEN.test(value)) return false;
  const segments = value.slice(REPO_PATH_PREFIX.length).split('/');
  return segments.every((s) => s !== '' && s !== '.' && s !== '..');
}
