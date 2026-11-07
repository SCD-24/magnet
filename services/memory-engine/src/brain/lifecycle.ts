/** Life of a lesson (brain spec section 6): promotion, demotion, archiving, pins, tombstones. Pure. */
import { identityOf } from './candidates.js';
import type { Candidate, LessonFix, LessonKind } from './candidates.js';
import type { Scoring } from './scoring.js';
import { DEFAULT_THRESHOLDS, MS_PER_DAY } from './thresholds.js';
import type { Thresholds } from './thresholds.js';

/** Stored state of a lesson; the brain.lesson state CHECK values. Pinned and deleted are flags. */
export type LessonState = 'candidate' | 'active' | 'strong' | 'archived';

/**
 * What one piece of evidence says: observed (the agent found the fix itself, or the dead end or
 * cheaper run recurred), or a served lesson that was followed and worked or failed, or corrected
 * (its served tasks were corrected, denied or failed clearly more than usual, see signals.ts).
 */
export type EvidenceOutcome = 'observed' | 'followed_worked' | 'followed_failed' | 'corrected';

/** One brain.lesson_evidence row without its id and user. */
export interface LessonEvidence {
  readonly taskId: string;
  readonly eventId: string;
  readonly outcome: EvidenceOutcome;
  readonly occurredAt: Date;
}

/** Evidence on its way in; clean when the outcomes it rests on carried no taint. */
export interface NewEvidence extends LessonEvidence {
  readonly clean: boolean;
}

/** A brain.lesson row without its user, edit text and version, plus its evidence rows. */
export interface Lesson {
  readonly id: string;
  readonly tool: string;
  readonly program?: string | undefined;
  readonly subcommand?: string | undefined;
  readonly shapeKey: string;
  readonly errorClass: string | null;
  readonly kind: LessonKind;
  readonly fix: LessonFix;
  readonly state: LessonState;
  readonly pinned: boolean;
  readonly deletedAt?: Date | undefined;
  readonly tasksSeen: number;
  readonly worked: number;
  readonly failed: number;
  readonly failedInRow: number;
  readonly firstSeen: Date;
  readonly lastSeen: Date;
  readonly lastUsed?: Date | undefined;
  readonly cleanEvidence: boolean;
  readonly evidence: readonly LessonEvidence[];
}

/** Promotion order; archived sits outside it. */
const LADDER: readonly LessonState[] = ['candidate', 'active', 'strong'];

function confirming(e: LessonEvidence): boolean {
  return e.outcome === 'observed' || e.outcome === 'followed_worked';
}

function latest(a: Date | undefined, b: Date): Date {
  return a !== undefined && a > b ? a : b;
}

/** State earned by the confirming runs: active at enough tasks, strong at enough runs and days. */
function promoted(
  evidence: readonly LessonEvidence[],
  t: Thresholds = DEFAULT_THRESHOLDS,
): LessonState {
  const runs = evidence.filter(confirming);
  const tasks = new Set(runs.map((e) => e.taskId)).size;
  const days = new Set(runs.map((e) => Math.floor(e.occurredAt.getTime() / MS_PER_DAY))).size;
  if (tasks < t.activationTasks) return 'candidate';
  return runs.length >= t.strongRuns && days >= t.strongDays ? 'strong' : 'active';
}

function demoted(state: LessonState): LessonState {
  const rank = LADDER.indexOf(state);
  return rank > 0 ? LADDER[rank - 1]! : state;
}

type Tally = Pick<
  Lesson,
  'worked' | 'failed' | 'failedInRow' | 'firstSeen' | 'lastSeen' | 'lastUsed'
>;

function tally(lesson: Lesson, e: LessonEvidence): Tally {
  const failed = e.outcome === 'followed_failed';
  const t = e.occurredAt;
  return {
    worked: lesson.worked + (failed ? 0 : 1),
    failed: lesson.failed + (failed ? 1 : 0),
    failedInRow: failed ? lesson.failedInRow + 1 : 0,
    firstSeen: t < lesson.firstSeen ? t : lesson.firstSeen,
    lastSeen: latest(lesson.lastSeen, t),
    lastUsed: e.outcome === 'observed' ? lesson.lastUsed : latest(lesson.lastUsed, t),
  };
}

/** Confirming evidence re-derives the state (reviving an archived lesson); followed failures demote. */
function stateAfter(
  lesson: Lesson,
  e: LessonEvidence,
  failedInRow: number,
  all: readonly LessonEvidence[],
  t: Thresholds = DEFAULT_THRESHOLDS,
): Pick<Lesson, 'state' | 'failedInRow'> {
  if (confirming(e)) return { state: promoted(all, t), failedInRow };
  if (lesson.pinned || failedInRow < t.demotionFailures)
    return { state: lesson.state, failedInRow };
  return { state: demoted(lesson.state), failedInRow: 0 };
}

/**
 * Add one piece of evidence to a lesson and move it through its states: active at 2 distinct
 * tasks, strong at 5 confirming runs over at least 3 days, down one state after 2 followed
 * failures in a row (never for a pinned lesson). Clean evidence is sticky. A tombstoned lesson,
 * and evidence the lesson already holds (same event), change nothing, so re-runs are safe.
 * @param lesson - the lesson as stored.
 * @param evidence - the new evidence.
 * @param t - the user's thresholds (default: the starting values).
 * @returns the updated lesson, or the same object when nothing changed.
 */
export function applyEvidence(
  lesson: Lesson,
  evidence: NewEvidence,
  t: Thresholds = DEFAULT_THRESHOLDS,
): Lesson {
  if (lesson.deletedAt !== undefined) return lesson;
  if (lesson.evidence.some((e) => e.eventId === evidence.eventId)) return lesson;
  const { clean, ...row } = evidence;
  const all = [...lesson.evidence, row];
  const counted = tally(lesson, row);
  const tasksSeen = new Set(all.filter(confirming).map((e) => e.taskId)).size;
  const cleanEvidence = lesson.cleanEvidence || clean;
  const state = stateAfter(lesson, row, counted.failedInRow, all, t);
  return { ...lesson, ...counted, ...state, tasksSeen, cleanEvidence, evidence: all };
}

/**
 * Demote a lesson one state for a correction, recording it as evidence so a re-run holding the
 * same evidence changes nothing. Pinned and tombstoned lessons, and a state with nothing below
 * it (candidate, archived), are returned unchanged.
 * @param lesson - the lesson as stored.
 * @param evidence - the correction, outcome corrected.
 * @returns the demoted lesson, or the same object when nothing changed.
 */
export function applyCorrection(lesson: Lesson, evidence: LessonEvidence): Lesson {
  if (lesson.pinned || lesson.deletedAt !== undefined) return lesson;
  if (lesson.evidence.some((e) => e.eventId === evidence.eventId)) return lesson;
  const state = demoted(lesson.state);
  if (state === lesson.state) return lesson;
  return { ...lesson, state, evidence: [...lesson.evidence, evidence] };
}

/**
 * A new lesson from its first candidate, in the candidate state with that one observation.
 * @param id - the new lesson's ULID, minted by the caller.
 * @param candidate - the candidate it starts from.
 * @param t - the user's thresholds (default: the starting values).
 * @returns the lesson.
 */
export function lessonFromCandidate(
  id: string,
  candidate: Candidate,
  t: Thresholds = DEFAULT_THRESHOLDS,
): Lesson {
  const { evidence, ...identity } = candidate;
  const empty: Lesson = {
    ...{ id, ...identity, state: 'candidate', pinned: false, cleanEvidence: false },
    ...{ tasksSeen: 0, worked: 0, failed: 0, failedInRow: 0, evidence: [] },
    ...{ firstSeen: evidence.occurredAt, lastSeen: evidence.occurredAt },
  };
  return applyEvidence(empty, { ...evidence, outcome: 'observed' }, t);
}

/**
 * Merge candidates into the stored lessons by identity: same key and same fix adds evidence to
 * the existing lesson, a new identity starts a new lesson. A tombstoned lesson keeps its identity
 * and takes no evidence, so a deleted lesson is never learned again.
 * @param lessons - the user's stored lessons, tombstones included.
 * @param candidates - candidates from extractCandidates().
 * @param nextId - mints a ULID for each new lesson.
 * @param t - the user's thresholds (default: the starting values).
 * @returns every lesson, updated or new.
 */
export function absorbCandidates(
  lessons: readonly Lesson[],
  candidates: readonly Candidate[],
  nextId: () => string,
  t: Thresholds = DEFAULT_THRESHOLDS,
): Lesson[] {
  const byIdentity = new Map(lessons.map((l) => [identityOf(l), l]));
  for (const c of candidates) {
    const key = identityOf(c);
    const known = byIdentity.get(key);
    const evidence: NewEvidence = { ...c.evidence, outcome: 'observed' };
    const next = known ? applyEvidence(known, evidence, t) : lessonFromCandidate(nextId(), c, t);
    byIdentity.set(key, next);
  }
  return [...byIdentity.values()];
}

/**
 * Fold scored serves into the lessons they name. A followed serve is evidence in time order:
 * followed and worked counts for the lesson, followed and failed counts against it (2 in a row
 * demote it, see applyEvidence). A serve that was not followed teaches the lesson nothing, and a
 * paused or tombstoned lesson takes nothing. Alternatives that worked instead join as candidates.
 * @param lessons - the user's lessons, tombstones included.
 * @param scoring - from scoreServes().
 * @param paused - the user's paused groups; their lessons and alternatives are left out.
 * @param nextId - mints a ULID for each new lesson.
 * @param t - the user's thresholds (default: the starting values).
 * @returns every lesson, updated or new; untouched lessons are the same objects.
 */
export function applyScores(
  lessons: readonly Lesson[],
  scoring: Scoring,
  paused: PausedGroups,
  nextId: () => string,
  t: Thresholds = DEFAULT_THRESHOLDS,
): Lesson[] {
  const byId = new Map(lessons.map((l) => [l.id, l]));
  const followed = scoring.scored.filter((s) => s.followed);
  followed.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
  for (const s of followed) {
    const lesson = byId.get(s.lessonId);
    if (lesson === undefined || isPaused(paused, lesson)) continue;
    const outcome: EvidenceOutcome = s.worked ? 'followed_worked' : 'followed_failed';
    const { taskId, eventId, occurredAt } = s;
    byId.set(
      lesson.id,
      applyEvidence(lesson, { taskId, eventId, occurredAt, outcome, clean: false }, t),
    );
  }
  const open = scoring.alternatives.filter((c) => !isPaused(paused, c));
  return absorbCandidates([...byId.values()], open, nextId, t);
}

/** One brain.paused_group row: a tool or program group the user paused, or paused and resumed. */
export interface PausedRow {
  readonly kind: 'tool' | 'program';
  readonly name: string;
  /** False once the user resumed the group. */
  readonly paused: boolean;
  /** When the group was resumed; null while it is paused. */
  readonly learnFrom: Date | null;
}

/** The tool and program groups a user paused, and when each resumed group learns from again. */
export interface PausedGroups {
  readonly tools: ReadonlySet<string>;
  readonly programs: ReadonlySet<string>;
  /** Resumed groups by `kind:name`: their outcomes before this time are never learned from. */
  readonly learnFrom: ReadonlyMap<string, Date>;
}

/**
 * Index the user's pause rows by kind: rows still paused, and the resume time of resumed ones.
 * @param rows - brain.paused_group rows.
 * @returns the paused tool and program names and the resumed groups' learn-from times.
 */
export function pausedGroups(rows: readonly PausedRow[]): PausedGroups {
  const names = (kind: PausedRow['kind']) =>
    new Set(rows.filter((r) => r.paused && r.kind === kind).map((r) => r.name));
  const learnFrom = new Map(
    rows.flatMap((r) =>
      !r.paused && r.learnFrom !== null ? [[`${r.kind}:${r.name}`, r.learnFrom] as const] : [],
    ),
  );
  return { tools: names('tool'), programs: names('program'), learnFrom };
}

/** Whether a candidate's evidence predates the resume of its tool group or program group. */
function beforeResume(paused: PausedGroups, c: Candidate): boolean {
  const keys = [`tool:${c.tool}`, ...(c.program === undefined ? [] : [`program:${c.program}`])];
  return keys.some((k) => {
    const from = paused.learnFrom.get(k);
    return from !== undefined && c.evidence.occurredAt < from;
  });
}

/**
 * Whether a lesson or candidate sits in a paused group, by its tool or by its program.
 * @param paused - the user's paused groups.
 * @param call - the lesson's or candidate's tool and program.
 * @returns true when either group is paused.
 */
export function isPaused(paused: PausedGroups, call: Pick<Lesson, 'tool' | 'program'>): boolean {
  if (paused.tools.has(call.tool)) return true;
  return call.program !== undefined && paused.programs.has(call.program);
}

/** What nextLessons needs from the run: ids, the reference time, paused groups and thresholds. */
export interface LearnRun {
  readonly nextId: () => string;
  readonly now: Date;
  readonly paused: PausedGroups;
  /** The user's thresholds; the starting values when absent. */
  readonly thresholds?: Thresholds | undefined;
}

/**
 * One learning pass: absorb the candidates, then decay. A paused group learns nothing: its
 * candidates start no lesson and add no evidence, and its lessons keep their stored state (no
 * promotion, demotion, revival or archiving) until the group is resumed. A resumed group takes
 * no candidate dated before its resume, so the paused period is never learned.
 * @param lessons - the user's stored lessons, tombstones included.
 * @param candidates - candidates from extractCandidates().
 * @param run - id source, reference time, paused groups and thresholds.
 * @returns every lesson, updated or new; a paused lesson is the stored object itself.
 */
export function nextLessons(
  lessons: readonly Lesson[],
  candidates: readonly Candidate[],
  run: LearnRun,
): Lesson[] {
  const open = candidates.filter((c) => !isPaused(run.paused, c) && !beforeResume(run.paused, c));
  const t = run.thresholds ?? DEFAULT_THRESHOLDS;
  const merged = absorbCandidates(lessons, open, run.nextId, t);
  return merged.map((l) => (isPaused(run.paused, l) ? l : decay(l, run.now, t)));
}

/**
 * Archive a lesson unused for 60 days, counting from its last use or last observation, whichever
 * is later. Pinned, tombstoned and already archived lessons are returned unchanged.
 * @param lesson - the lesson.
 * @param now - the reference time.
 * @param t - the user's thresholds (default: the starting values).
 * @returns the lesson, archived when it went unused too long.
 */
export function decay(lesson: Lesson, now: Date, t: Thresholds = DEFAULT_THRESHOLDS): Lesson {
  if (lesson.pinned || lesson.deletedAt !== undefined || lesson.state === 'archived') return lesson;
  const idleMs = now.getTime() - latest(lesson.lastUsed, lesson.lastSeen).getTime();
  return idleMs >= t.archiveAfterDays * MS_PER_DAY ? { ...lesson, state: 'archived' } : lesson;
}
