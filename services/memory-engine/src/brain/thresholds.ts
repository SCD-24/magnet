/** Brain thresholds. Starting values and floors from the brain concepts spec, section 6. */

/** Window over which base rates are computed, in days. Fixed, not tuned. */
export const BASE_RATE_WINDOW_DAYS = 90;

/** Milliseconds in one day. */
export const MS_PER_DAY = 86_400_000;

/** Observations a call kind needs before its base rate counts. Starts at 3. */
export const MIN_OBSERVATIONS = 3;

/** A failure is a surprise when calls of that kind succeeded at least this share of the time. */
export const SURPRISE_SUCCESS_RATE = 0.7;

/** Separate tasks before a lesson is active. Floor, never tuned below. */
export const ACTIVATION_TASKS_FLOOR = 2;

/** Confirming runs before a lesson is strong. Floor, never tuned below. */
export const STRONG_RUNS_FLOOR = 5;

/** Days the strong-lesson confirming runs must span at minimum. */
export const STRONG_DAYS_FLOOR = 3;

/** Followed failures in a row before a lesson is demoted. */
export const DEMOTION_FAILURES = 2;

/** How many times cheaper a variant must be to count as a cheaper way. */
export const CHEAPER_FACTOR = 3;

/** Runs of each variant needed to compare costs. */
export const CHEAPER_MIN_RUNS = 5;

/** Share of advice withheld to retest, as 1 in N. */
export const RETEST_ONE_IN = 10;

/** Days unused before a lesson is archived. */
export const ARCHIVE_AFTER_DAYS = 60;

/** Distinct programs needed to link a fix across groups. Fixed at three. */
export const CONNECTION_MIN_PROGRAMS = 3;

/** Served tasks a lesson needs before its correction rate is compared with the user's usual one. */
export const SIGNAL_MIN_SERVED_TASKS = 5;

/** How far a lesson's bad-task rate must sit above the user's usual rate before it is demoted. */
export const SIGNAL_RATE_MARGIN = 0.3;

/** A takeover counts against a task when it comes at most this long after the task's last action. */
export const TAKEOVER_AFTER_ACTION_MS = 120_000;
