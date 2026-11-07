/**
 * Roll-up step of the offline brain job (see job.ts), after the lessons are written: split roll-ups
 * back out of the keys where they were followed and failed, then write the parents rollUps()
 * yields. Runs in the user's transaction as brain_writer; a re-run over the same rows changes nothing.
 */
import type pg from 'pg';
import type { TaskOutcome } from './candidates.js';
import { writeLesson } from './job-steps.js';
import type { Stored, UserRun } from './job-steps.js';
import type { Lesson, PausedGroups } from './lifecycle.js';
import { rollUps } from './rollup.js';
import type { MarkedLesson, RollupMarks } from './rollup.js';
import { splitBacks } from './scoring.js';
import type { ServedToScore } from './scoring.js';
import { BASE_RATE_WINDOW_DAYS, MS_PER_DAY } from './thresholds.js';

const MARKS_SQL = 'SELECT id, rollup, excluded_keys AS "excludedKeys", version FROM brain.lesson';
// Served rows (mode on) of roll-ups that were followed and failed, inside the outcome window.
const FAILED_SQL = `SELECT s.id, s.task_id AS "taskId", s.lesson_id AS "lessonId",
    s.served_at AS "servedAt", s.withheld
  FROM brain.served s JOIN brain.lesson l ON l.id = s.lesson_id
  WHERE l.rollup AND s.mode = 'on' AND s.followed AND NOT s.worked AND s.served_at > $1`;
// Once per key: a key already excluded is left as it is.
const SPLIT_SQL = `UPDATE brain.lesson
  SET excluded_keys = array_append(excluded_keys, $2::text), version = version + 1
  WHERE id = $1 AND rollup AND NOT ($2::text = ANY(excluded_keys))`;
const MARK_SQL = 'UPDATE brain.lesson SET rollup = true WHERE id = $1';

type MarkRow = RollupMarks & { readonly id: string; readonly version: number };

async function readMarks(c: pg.PoolClient): Promise<Map<string, MarkRow>> {
  const rows = (await c.query<MarkRow>(MARKS_SQL)).rows;
  return new Map(rows.map((r) => [r.id, r]));
}

function withMarks(lessons: readonly Lesson[], marks: ReadonlyMap<string, MarkRow>) {
  return lessons.map((l): MarkedLesson => {
    const m = marks.get(l.id);
    return { ...l, rollup: m?.rollup ?? false, excludedKeys: m?.excludedKeys ?? [] };
  });
}

/** Append each split-back key to its roll-up; returns how many roll-ups changed. */
async function splitBack(
  c: pg.PoolClient,
  run: UserRun,
  lessons: readonly MarkedLesson[],
  outcomes: readonly TaskOutcome[],
): Promise<number> {
  const since = new Date(run.now.getTime() - BASE_RATE_WINDOW_DAYS * MS_PER_DAY);
  const rows = (await c.query<ServedToScore>(FAILED_SQL, [since])).rows;
  let changed = 0;
  for (const s of splitBacks(rows, lessons, outcomes)) {
    changed += (await c.query(SPLIT_SQL, [s.lessonId, s.key])).rowCount ?? 0;
  }
  return changed;
}

/** Write one parent; a new one is marked as a roll-up in the same transaction. */
async function writeParent(c: pg.PoolClient, run: UserRun, stored: Stored, l: MarkedLesson) {
  const isNew = !stored.byId.has(l.id);
  const written = await writeLesson(c, run, stored, l);
  if (written && isNew) await c.query(MARK_SQL, [l.id]);
  return written;
}

/**
 * Split roll-ups back, then roll up: write each new or grown parent with its evidence.
 * @param c - client inside the user's transaction, as brain_writer.
 * @param run - the user, time, id source and thresholds of the run.
 * @param learnt - the lessons as this run wrote them (tombstones included) and the paused groups.
 * @param outcomes - the outcomes this run learned from.
 * @returns every lesson with its roll-up marks, the parents written by this pass included.
 */
export async function rollUp(
  c: pg.PoolClient,
  run: UserRun,
  learnt: { readonly lessons: readonly Lesson[]; readonly paused: PausedGroups },
  outcomes: readonly TaskOutcome[],
): Promise<MarkedLesson[]> {
  let marks = await readMarks(c);
  if ((await splitBack(c, run, withMarks(learnt.lessons, marks), outcomes)) > 0) {
    marks = await readMarks(c);
  }
  const lessons = withMarks(learnt.lessons, marks);
  const byId = new Map(lessons.map((l) => [l.id, l]));
  const versions = new Map([...marks.values()].map((m) => [m.id, m.version]));
  const stored: Stored = { lessons, byId: new Map(byId), versions, paused: learnt.paused };
  const out = new Map(byId);
  for (const p of rollUps(lessons, { ...run, paused: learnt.paused })) {
    if (await writeParent(c, run, stored, p)) out.set(p.id, p);
  }
  return [...out.values()];
}
