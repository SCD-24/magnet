/** Scoring of served lessons (brain spec section 7): followed or not, worked or not. Pure; no I/O. */
import type {
  Candidate,
  CandidateEvidence,
  LessonFix,
  LessonKind,
  TaskOutcome,
} from './candidates.js';
import { keyAt, ladder } from './keys.js';
import type { CallShape } from './keys.js';
import { screen } from './screen.js';

/** The lesson fields scoring reads. */
export interface ScoredLesson {
  readonly id: string;
  readonly tool: string;
  readonly program?: string | undefined;
  readonly shapeKey: string;
  readonly errorClass: string | null;
  readonly kind: LessonKind;
  readonly fix: LessonFix;
}

/** An unscored brain.served row (mode on): enough to find the call that came after it. */
export interface ServedToScore {
  readonly id: string;
  readonly taskId: string;
  readonly lessonId: string;
  readonly servedAt: Date;
  /** The lesson was held back from the agent to retest it, so it cannot have been followed. */
  readonly withheld: boolean;
}

/** One served row scored: the next same-kind call decides followed and worked. */
export interface ScoredServe {
  readonly servedId: string;
  readonly lessonId: string;
  readonly taskId: string;
  readonly followed: boolean;
  readonly worked: boolean;
  /** The next same-kind call, which is the evidence's event. */
  readonly eventId: string;
  readonly occurredAt: Date;
}

/** Scored rows, and the alternatives that worked where the served lesson was not followed. */
export interface Scoring {
  readonly scored: readonly ScoredServe[];
  readonly alternatives: readonly Candidate[];
}

const sorted = (names: readonly string[]): string[] => [...names].sort();

/** Whether two shapes are the same call kind with the same names. */
export function sameShape(a: CallShape, b: CallShape): boolean {
  const same = a.tool === b.tool && (a.program ?? '') === (b.program ?? '');
  const sub = (a.subcommand ?? '') === (b.subcommand ?? '');
  return same && sub && sorted(a.names).join() === sorted(b.names).join();
}

/** The kind of call the lesson speaks to: its program, or any program for a swap or an order. */
function sameKind(lesson: ScoredLesson, call: CallShape): boolean {
  if (call.tool !== lesson.tool) return false;
  const anyProgram = lesson.kind === 'order' || lesson.kind === 'substitute';
  return anyProgram || (call.program ?? '') === (lesson.program ?? '');
}

function appliesFix(fix: LessonFix, call: CallShape): boolean {
  const { added = [], removed = [], subcommand } = fix;
  const subOk = subcommand === undefined || (call.subcommand ?? '') === subcommand;
  const has = (n: string): boolean => call.names.includes(n);
  return subOk && added.every(has) && !removed.some(has);
}

/**
 * Whether a call matches the lesson's fix shape: a fix adds its names, drops its removed names and
 * takes its subcommand; an order or a substitute is the call it names; a cheaper way is the
 * variant's names; a dead end is followed by any call of another shape.
 * @param lesson - the served lesson.
 * @param call - the call after it.
 * @returns true when the call is what the lesson advised.
 */
export function isFollowed(lesson: ScoredLesson, call: CallShape): boolean {
  const { kind, fix } = lesson;
  if (kind === 'fix') return appliesFix(fix, call);
  if (kind === 'order') return fix.first !== undefined && sameShape(call, fix.first);
  if (kind === 'substitute') return fix.substitute !== undefined && sameShape(call, fix.substitute);
  if (kind === 'cheaper') return sorted(fix.variant ?? []).join() === sorted(call.names).join();
  return keyAt(call, 'shape') !== lesson.shapeKey;
}

function inTime(a: TaskOutcome, b: TaskOutcome): number {
  return a.occurredAt.getTime() - b.occurredAt.getTime() || a.eventId.localeCompare(b.eventId);
}

function nextCall(
  row: ServedToScore,
  lesson: ScoredLesson,
  outcomes: readonly TaskOutcome[],
): TaskOutcome | undefined {
  const later = outcomes.filter(
    (o) => o.taskId === row.taskId && o.occurredAt > row.servedAt && sameKind(lesson, o.callShape),
  );
  return later.sort(inTime)[0];
}

/** The failure the lesson was served after: the latest one of its error class before the serve. */
function failureBefore(
  row: ServedToScore,
  lesson: ScoredLesson,
  outcomes: readonly TaskOutcome[],
): TaskOutcome | undefined {
  const failed = outcomes.filter(
    (o) =>
      o.taskId === row.taskId &&
      o.status !== 'ok' &&
      o.errorClass === lesson.errorClass &&
      o.occurredAt <= row.servedAt &&
      ladder(o.callShape).includes(lesson.shapeKey),
  );
  return failed.sort(inTime).at(-1);
}

function namesFix(from: CallShape, to: CallShape): LessonFix {
  const before = new Set(from.names);
  const after = new Set(to.names);
  const added = sorted([...after].filter((n) => !before.has(n)));
  const removed = sorted([...before].filter((n) => !after.has(n)));
  const changed = (from.subcommand ?? '') !== (to.subcommand ?? '');
  return { added, removed, ...(changed ? { subcommand: to.subcommand ?? '' } : {}) };
}

function evidenceOf(failure: TaskOutcome, call: TaskOutcome): CandidateEvidence {
  const clean = failure.taint.length === 0 && call.taint.length === 0;
  const { taskId, eventId, occurredAt } = call;
  return { taskId, eventId, occurredAt, clean };
}

/** The call that worked instead of the advice, as a fix (same program) or a substitute. */
function alternativeOf(failure: TaskOutcome, call: TaskOutcome): Candidate | undefined {
  const to = call.callShape;
  const swap = (to.program ?? '') !== (failure.callShape.program ?? '');
  const fix: LessonFix = swap
    ? { substitute: { ...to, names: sorted(to.names) } }
    : namesFix(failure.callShape, to);
  if (!screen({ names: swap ? to.names : (fix.added ?? []) }).ok) return undefined;
  const { tool, program, subcommand } = failure.callShape;
  const shapeKey = keyAt(failure.callShape, 'shape')!;
  const identity = {
    shapeKey,
    errorClass: failure.errorClass,
    kind: swap ? 'substitute' : 'fix',
    fix,
  } as const;
  return { ...identity, tool, program, subcommand, evidence: evidenceOf(failure, call) };
}

function scoreOne(
  row: ServedToScore,
  lesson: ScoredLesson,
  call: TaskOutcome,
  outcomes: readonly TaskOutcome[],
): { scored: ScoredServe; alternative?: Candidate | undefined } {
  const followed = !row.withheld && isFollowed(lesson, call.callShape);
  const worked = call.status === 'ok';
  const { eventId, occurredAt } = call;
  const ids = { servedId: row.id, lessonId: row.lessonId, taskId: row.taskId };
  const scored = { ...ids, followed, worked, eventId, occurredAt };
  if (followed || !worked || row.withheld) return { scored };
  const failure = failureBefore(row, lesson, outcomes);
  return { scored, alternative: failure && alternativeOf(failure, call) };
}

/**
 * Score served rows against the calls that came after them. The next call of the lesson's kind in
 * the same task decides: followed when it matches the lesson's fix shape, worked when it
 * succeeded. A withheld lesson is never followed. Not followed and worked also yields a candidate
 * alternative from the failure the lesson was served after. A row with no later call is left out,
 * to be scored once its task makes one.
 * @param rows - unscored served rows (mode on).
 * @param lessons - the lessons they name.
 * @param outcomes - tool outcomes of the rows' tasks, any order.
 * @returns the scored rows and the alternatives.
 */
export function scoreServes(
  rows: readonly ServedToScore[],
  lessons: readonly ScoredLesson[],
  outcomes: readonly TaskOutcome[],
): Scoring {
  const byId = new Map(lessons.map((l) => [l.id, l]));
  const scored: ScoredServe[] = [];
  const alternatives: Candidate[] = [];
  for (const row of rows) {
    const lesson = byId.get(row.lessonId);
    const call = lesson && nextCall(row, lesson, outcomes);
    if (lesson === undefined || call === undefined) continue;
    const one = scoreOne(row, lesson, call, outcomes);
    scored.push(one.scored);
    if (one.alternative) alternatives.push(one.alternative);
  }
  return { scored, alternatives };
}
