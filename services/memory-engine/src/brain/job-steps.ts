/**
 * Steps of the offline brain job (see job.ts): writing lessons and their evidence, scoring the
 * served rows of mode on against the calls that followed them, and the correctness signals.
 */
import { lookbackFloor } from '@magnet/db';
import type pg from 'pg';
import type { TaskOutcome } from './candidates.js';
import { applyScores } from './lifecycle.js';
import type { Lesson, LessonEvidence, PausedGroups } from './lifecycle.js';
import { scoreServes } from './scoring.js';
import type { ServedToScore } from './scoring.js';
import { readServedOn } from './signals-read.js';
import { applySignals, checkSignals, toSignal } from './signals.js';
import type { Action, SignalRow } from './signals.js';
import { BASE_RATE_WINDOW_DAYS, MS_PER_DAY } from './thresholds.js';
import type { Thresholds } from './thresholds.js';

/** Who a job run is for, when, where its row ids come from, and the user's thresholds. */
export interface UserRun {
  readonly userId: string;
  readonly now: Date;
  readonly nextId: () => string;
  /** The user's thresholds, loaded in the run's transaction; the starting values when absent. */
  readonly thresholds?: Thresholds | undefined;
}

/** One user's lessons as stored, with their versions and paused groups. */
export interface Stored {
  readonly lessons: readonly Lesson[];
  readonly byId: ReadonlyMap<string, Lesson>;
  readonly versions: ReadonlyMap<string, number>;
  readonly paused: PausedGroups;
}

const INSERT_LESSON_SQL = `INSERT INTO brain.lesson (id, user_id, tool, program, subcommand,
    shape_key, error_class, kind, fix, state, tasks_seen, worked, failed, failed_in_row,
    first_seen, last_seen, last_used, clean_evidence)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
  ON CONFLICT ON CONSTRAINT lesson_identity DO NOTHING`;
// Only derived columns: pins, edits and tombstones are the user's and are never overwritten.
const UPDATE_LESSON_SQL = `UPDATE brain.lesson SET state = $3, tasks_seen = $4, worked = $5,
    failed = $6, failed_in_row = $7, first_seen = $8, last_seen = $9, last_used = $10,
    clean_evidence = $11, version = version + 1
  WHERE id = $1 AND version = $2 AND deleted_at IS NULL`;
const INSERT_EVIDENCE_SQL = `INSERT INTO brain.lesson_evidence
    (id, user_id, lesson_id, task_id, event_id, outcome, occurred_at)
  SELECT id, $1::text, $2::text, task, event, outcome, at
  FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::timestamptz[])
    AS e(id, task, event, outcome, at)`;

/** A missing value as SQL NULL. */
export const nullable = <T>(v: T | undefined): T | null => (v === undefined ? null : v);

async function insertEvidence(
  c: pg.PoolClient,
  run: UserRun,
  lessonId: string,
  rows: readonly LessonEvidence[],
): Promise<void> {
  if (rows.length === 0) return;
  await c.query(INSERT_EVIDENCE_SQL, [
    run.userId,
    lessonId,
    rows.map(() => run.nextId()),
    rows.map((e) => e.taskId),
    rows.map((e) => e.eventId),
    rows.map((e) => e.outcome),
    rows.map((e) => e.occurredAt),
  ]);
}

const derived = (l: Lesson): unknown[] => [
  ...[l.state, l.tasksSeen, l.worked, l.failed, l.failedInRow],
  ...[l.firstSeen, l.lastSeen, nullable(l.lastUsed), l.cleanEvidence],
];

async function insertLesson(c: pg.PoolClient, run: UserRun, l: Lesson): Promise<boolean> {
  const head = [l.id, run.userId, l.tool, nullable(l.program), nullable(l.subcommand)];
  const identity = [l.shapeKey, l.errorClass, l.kind, JSON.stringify(l.fix)];
  const res = await c.query(INSERT_LESSON_SQL, [...head, ...identity, ...derived(l)]);
  return (res.rowCount ?? 0) > 0;
}

/** Write one lesson if it is new or changed; returns whether a row was written. */
export async function writeLesson(c: pg.PoolClient, run: UserRun, stored: Stored, l: Lesson) {
  const before = stored.byId.get(l.id);
  if (before === l) return false;
  if (before === undefined) {
    const inserted = await insertLesson(c, run, l);
    if (inserted) await insertEvidence(c, run, l.id, l.evidence);
    return inserted;
  }
  const res = await c.query(UPDATE_LESSON_SQL, [l.id, stored.versions.get(l.id), ...derived(l)]);
  // A concurrent user edit bumped the version: skip; the next run re-derives this lesson.
  if ((res.rowCount ?? 0) === 0) return false;
  const known = new Set(before.evidence.map((e) => e.eventId));
  await insertEvidence(
    c,
    run,
    l.id,
    l.evidence.filter((e) => !known.has(e.eventId)),
  );
  return true;
}

// Rows of mode on not yet scored; shadow rows were never shown to the agent, so they stay unscored.
// Analogy rows name a lesson of other programs: connect() (connections-run.ts) reads them itself.
const UNSCORED_SQL = `SELECT id, task_id AS "taskId", lesson_id AS "lessonId",
  served_at AS "servedAt", withheld FROM brain.served
  WHERE mode = 'on' AND NOT analogy AND followed IS NULL AND served_at > $1`;
const SCORE_SQL = `UPDATE brain.served v SET followed = s.followed, worked = s.worked
  FROM unnest($1::text[], $2::boolean[], $3::boolean[]) AS s(id, followed, worked)
  WHERE v.id = s.id`;

/**
 * Score the user's unscored served rows (mode on) against the outcomes, write followed and worked
 * on them, and fold the result into the lessons: followed evidence, demotions, and alternatives.
 * Once per user per run, before the lessons are written.
 * @param c - client inside the user's transaction, as brain_writer.
 * @param run - the user, time and id source of the run.
 * @param lessons - the lessons after this run's learning.
 * @param paused - the user's paused groups.
 * @param outcomes - the outcomes this run learned from.
 * @returns the lessons, updated or new.
 */
export async function scoreServed(
  c: pg.PoolClient,
  run: UserRun,
  lessons: readonly Lesson[],
  paused: PausedGroups,
  outcomes: readonly TaskOutcome[],
): Promise<Lesson[]> {
  const since = new Date(run.now.getTime() - BASE_RATE_WINDOW_DAYS * MS_PER_DAY);
  const rows = (await c.query<ServedToScore>(UNSCORED_SQL, [since])).rows;
  const scoring = scoreServes(rows, lessons, outcomes);
  if (scoring.scored.length === 0) return [...lessons];
  const { scored } = scoring;
  await c.query(SCORE_SQL, [
    scored.map((s) => s.servedId),
    scored.map((s) => s.followed),
    scored.map((s) => s.worked),
  ]);
  return applyScores(lessons, scoring, paused, run.nextId, run.thresholds);
}

/** What the signal step reads: the signal rows, the tool calls learned from, and the cursor. */
export interface SignalSources {
  readonly rows: readonly SignalRow[];
  readonly actions: readonly Action[];
  readonly cursor: string | null;
}

/**
 * Judge the lessons by the correctness signals (signals.ts) and demote those served into tasks
 * that went bad clearly more often than usual. Once per user per run, before the lessons are
 * written; a re-run over the same events changes nothing.
 * @param c - client inside the user's transaction, as brain_writer.
 * @param run - the user and time of the run.
 * @param lessons - the lessons after scoring.
 * @param paused - the user's paused groups.
 * @param sources - signal rows, tool calls and the job cursor.
 * @returns every lesson; untouched lessons are the same objects.
 */
export async function correctBySignals(
  c: pg.PoolClient,
  run: UserRun,
  lessons: readonly Lesson[],
  paused: PausedGroups,
  sources: SignalSources,
): Promise<Lesson[]> {
  const { rows, actions, cursor } = sources;
  const signals = rows.flatMap((r) => toSignal(r, actions) ?? []);
  const tasks = new Set(actions.map((a) => a.taskId));
  const input = {
    signals: [...signals, ...checkSignals(actions)],
    tasks,
    floor: lookbackFloor(cursor),
  };
  const served = await readServedOn(c, run);
  return applySignals(lessons, { ...input, served }, paused, run.thresholds);
}
