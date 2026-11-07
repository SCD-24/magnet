/**
 * The tuner's database side (see tuner.ts): once a week per user, inside the job's transaction and
 * under its per-user lock, read the review counts, propose and replay one step, and write it to
 * brain.threshold with a brain.threshold_change row. A failure rolls back only the tuner's writes.
 */
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import type { UserRun } from './job-steps.js';
import type { Lesson, PausedGroups } from './lifecycle.js';
import type { ShadowOutcome } from './shadow.js';
import { BASE_RATE_WINDOW_DAYS, DEFAULT_THRESHOLDS, MS_PER_DAY, TUNABLE } from './thresholds.js';
import type { Thresholds } from './thresholds.js';
import { decide, dueForReview, knobsOf } from './tuner.js';
import type { Review, Step, ThresholdRow } from './tuner.js';

/** Most raise rows read to find the most recently raised threshold. */
const MAX_RAISES = 100;

const LAST_TUNED_SQL = 'SELECT last_tuned_at FROM brain.job_state';
const ENABLED_SQL = `SELECT EXISTS (SELECT 1 FROM brain.setting WHERE mode IN ('shadow', 'on'))
  AS enabled`;
// Only last_tuned_at: the cursor and learn_from belong to the learner and "start over".
const MARK_TUNED_SQL = `INSERT INTO brain.job_state (user_id, last_tuned_at) VALUES ($1, $2)
  ON CONFLICT (user_id) DO UPDATE SET last_tuned_at = EXCLUDED.last_tuned_at, updated_at = now()`;
const FOLLOWED_SQL = `SELECT count(*)::int AS followed,
    count(*) FILTER (WHERE outcome = 'followed_worked')::int AS worked
  FROM brain.lesson_evidence
  WHERE outcome IN ('followed_worked', 'followed_failed') AND occurred_at > $1 AND occurred_at <= $2`;
// Withheld rows are never followed: one that worked is the comparison showing the advice unneeded.
const WASTED_SQL = `SELECT count(*)::int AS "beforeCalls",
    count(*) FILTER (WHERE NOT followed AND worked)::int AS wasted
  FROM brain.served
  WHERE mode = 'on' AND stage = 'before_call' AND followed IS NOT NULL
    AND served_at > $1 AND served_at <= $2`;
const ROWS_SQL = 'SELECT name, value, floor, ceiling, locked FROM brain.threshold';
const RAISED_SQL = `SELECT name FROM brain.threshold_change
  WHERE kind = 'tuned' AND new_value > old_value ORDER BY at DESC, id DESC LIMIT $1`;
const INSERT_CHANGE_SQL = `INSERT INTO brain.threshold_change
    (id, user_id, name, old_value, new_value, reason, at, kind)
  VALUES ($1, $2, $3, $4, $5, $6, $7, 'tuned')`;
const UPSERT_THRESHOLD_SQL = `INSERT INTO brain.threshold
    (user_id, name, value, floor, ceiling, reason, updated_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7)
  ON CONFLICT (user_id, name) DO UPDATE
    SET value = EXCLUDED.value, reason = EXCLUDED.reason, updated_at = EXCLUDED.updated_at
  WHERE NOT threshold.locked`;

/** What the job hands the tuner: the lessons after learning and the window's outcomes. */
export interface TuneSources {
  readonly lessons: readonly Lesson[];
  readonly paused: PausedGroups;
  /** Outcomes the run learned from (the 90-day window), replayed in memory. */
  readonly outcomes: readonly ShadowOutcome[];
}

/** Due a review and in shadow or on mode; marks the review when it is. */
async function startReview(c: pg.PoolClient, run: UserRun): Promise<boolean> {
  const last = (await c.query<{ last_tuned_at: Date | null }>(LAST_TUNED_SQL)).rows[0];
  if (!dueForReview(last?.last_tuned_at ?? null, run.now)) return false;
  const { enabled } = (await c.query<{ enabled: boolean }>(ENABLED_SQL)).rows[0]!;
  if (!enabled) return false;
  await c.query(MARK_TUNED_SQL, [run.userId, run.now]);
  return true;
}

async function readReview(c: pg.PoolClient, since: Date, now: Date): Promise<Review> {
  const followed = (await c.query<Pick<Review, 'followed' | 'worked'>>(FOLLOWED_SQL, [since, now]))
    .rows[0]!;
  const wasted = (await c.query<Pick<Review, 'beforeCalls' | 'wasted'>>(WASTED_SQL, [since, now]))
    .rows[0]!;
  return { ...followed, ...wasted };
}

async function writeStep(c: pg.PoolClient, run: UserRun, step: Step): Promise<void> {
  const band = TUNABLE.find((t) => t.name === step.name)!;
  const { name, from, to, reason } = step;
  await c.query(INSERT_CHANGE_SQL, [run.nextId(), run.userId, name, from, to, reason, run.now]);
  const values = [run.userId, name, to, band.floor, band.ceiling, reason, run.now];
  await c.query(UPSERT_THRESHOLD_SQL, values);
}

async function review(c: pg.PoolClient, run: UserRun, sources: TuneSources, logger: Logger) {
  if (!(await startReview(c, run))) return;
  const since = new Date(run.now.getTime() - BASE_RATE_WINDOW_DAYS * MS_PER_DAY);
  const counts = await readReview(c, since, run.now);
  const rows = (await c.query<ThresholdRow>(ROWS_SQL)).rows;
  const raised = (await c.query<{ name: keyof Thresholds }>(RAISED_SQL, [MAX_RAISES])).rows;
  const thresholds = run.thresholds ?? DEFAULT_THRESHOLDS;
  const decision = decide({
    ...{ review: counts, knobs: knobsOf(thresholds, rows), thresholds },
    raised: raised.map((r) => r.name),
    replay: { ...sources, since },
  });
  if (decision === undefined) return;
  const { step, applied, current, proposed } = decision;
  if (applied) await writeStep(c, run, step);
  const event = applied ? 'brain.tuner.tuned' : 'brain.tuner.vetoed';
  logger.info({ event, userId: run.userId, ...step, current, proposed }, 'brain tuner review');
}

/**
 * Review one user's thresholds when due: at most once in 7 days, only in shadow or on mode, at
 * most one step, kept only when the replay allows it. Runs inside the job's transaction (its
 * per-user lock already held) as brain_writer, behind a savepoint: a failure is logged and rolls
 * back only the tuner's writes, so the learner's writes and the cursor still commit.
 * @param c - client inside the user's transaction, as brain_writer.
 * @param run - the user, time, id source and thresholds of the run.
 * @param sources - lessons after learning, paused groups, and the window's outcomes.
 * @param logger - where the review and any failure are logged.
 */
export async function tuneUser(
  c: pg.PoolClient,
  run: UserRun,
  sources: TuneSources,
  logger: Logger,
): Promise<void> {
  await c.query('SAVEPOINT brain_tuner');
  try {
    await review(c, run, sources, logger);
    await c.query('RELEASE SAVEPOINT brain_tuner');
  } catch (err) {
    await c.query('ROLLBACK TO SAVEPOINT brain_tuner');
    const message = err instanceof Error ? err.message : String(err);
    logger.error(
      { event: 'brain.tuner.failed', userId: run.userId, err: message },
      'brain tuner failed',
    );
  }
}
