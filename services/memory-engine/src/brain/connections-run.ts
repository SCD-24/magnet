/**
 * Connections step of the offline brain job (see job.ts), after the roll-up pass: exclude the
 * programs whose served analogy was followed and failed, then create, refresh or delete the
 * user's brain.lesson_link rows as connections.ts computes them. Runs in the user's transaction as
 * brain_writer; a re-run over the same rows changes nothing.
 */
import type pg from 'pg';
import type { TaskOutcome } from './candidates.js';
import { linkChanges, wantedLinks } from './connections.js';
import type { StoredLink } from './connections.js';
import type { UserRun } from './job-steps.js';
import type { PausedGroups } from './lifecycle.js';
import type { MarkedLesson } from './rollup.js';
import { analogyExclusions } from './scoring.js';
import type { ServedToScore } from './scoring.js';
import { BASE_RATE_WINDOW_DAYS, MS_PER_DAY } from './thresholds.js';

const LINKS_SQL = `SELECT id, fix, error_class AS "errorClass", member_lessons AS "memberLessons",
  excluded_programs AS "excludedPrograms" FROM brain.lesson_link`;
// Served analogy rows (mode on) inside the outcome window.
const ANALOGY_SQL = `SELECT id, task_id AS "taskId", lesson_id AS "lessonId",
    served_at AS "servedAt", withheld
  FROM brain.served WHERE analogy AND mode = 'on' AND served_at > $1`;
// excluded_programs only grows: a program already excluded is left as it is.
const EXCLUDE_SQL = `UPDATE brain.lesson_link
  SET excluded_programs = array_append(excluded_programs, $2::text), updated_at = now()
  WHERE $1::text = ANY(member_lessons) AND NOT ($2::text = ANY(excluded_programs))`;
// A refresh rewrites the members only; the excluded programs are kept.
const UPSERT_SQL = `INSERT INTO brain.lesson_link (id, user_id, fix, error_class, member_lessons)
  VALUES ($1, $2, $3::jsonb, $4, $5::text[])
  ON CONFLICT ON CONSTRAINT lesson_link_identity DO UPDATE
    SET member_lessons = EXCLUDED.member_lessons, updated_at = now()
  WHERE lesson_link.member_lessons IS DISTINCT FROM EXCLUDED.member_lessons`;
const DELETE_SQL = 'DELETE FROM brain.lesson_link WHERE id = ANY($1::text[])';

async function exclude(
  c: pg.PoolClient,
  run: UserRun,
  lessons: readonly MarkedLesson[],
  outcomes: readonly TaskOutcome[],
): Promise<void> {
  const since = new Date(run.now.getTime() - BASE_RATE_WINDOW_DAYS * MS_PER_DAY);
  const rows = (await c.query<ServedToScore>(ANALOGY_SQL, [since])).rows;
  for (const e of analogyExclusions(rows, lessons, outcomes)) {
    await c.query(EXCLUDE_SQL, [e.lessonId, e.program]);
  }
}

/**
 * Exclude programs from links by their failed analogies, then write the links the lessons call
 * for and delete the ones they no longer do.
 * @param c - client inside the user's transaction, as brain_writer.
 * @param run - the user, time and id source of the run.
 * @param learnt - every lesson with its roll-up marks (tombstones included) and the paused groups.
 * @param outcomes - the outcomes this run learned from.
 * @returns how many links were written or deleted.
 */
export async function connect(
  c: pg.PoolClient,
  run: UserRun,
  learnt: { readonly lessons: readonly MarkedLesson[]; readonly paused: PausedGroups },
  outcomes: readonly TaskOutcome[],
): Promise<number> {
  await exclude(c, run, learnt.lessons, outcomes);
  const stored = (await c.query<StoredLink>(LINKS_SQL)).rows;
  const { upserts, removed } = linkChanges(wantedLinks(learnt.lessons, learnt.paused), stored);
  let changed = 0;
  for (const w of upserts) {
    const params = [run.nextId(), run.userId, JSON.stringify(w.fix), w.errorClass, w.memberLessons];
    changed += (await c.query(UPSERT_SQL, params)).rowCount ?? 0;
  }
  if (removed.length > 0) changed += (await c.query(DELETE_SQL, [removed])).rowCount ?? 0;
  return changed;
}
