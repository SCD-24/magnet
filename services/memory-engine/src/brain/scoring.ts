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

export interface ScoredLesson {
  readonly id: string;
  readonly tool: string;
  readonly program?: string | undefined;
  readonly shapeKey: string;
  readonly errorClass: string | null;
  readonly kind: LessonKind;
  readonly fix: LessonFix;
  readonly rollup?: boolean | undefined;
}

export interface ServedToScore {
  readonly id: string;
  readonly taskId: string;
  readonly lessonId: string;
  readonly servedAt: Date;
  readonly withheld: boolean;
}

export interface ScoredServe {
  readonly servedId: string;
  readonly lessonId: string;
  readonly taskId: string;
  readonly followed: boolean;
  readonly worked: boolean;
  readonly eventId: string;
  readonly occurredAt: Date;
}

export interface Scoring {
  readonly scored: readonly ScoredServe[];
  readonly alternatives: readonly Candidate[];
}

const sorted = (names: readonly string[]): string[] => [...names].sort();

export function sameShape(a: CallShape, b: CallShape): boolean {
  const same = a.tool === b.tool && (a.program ?? '') === (b.program ?? '');
  const sub = (a.subcommand ?? '') === (b.subcommand ?? '');
  return same && sub && sorted(a.names).join() === sorted(b.names).join();
}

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

export function isFollowed(lesson: ScoredLesson, call: CallShape): boolean {
  const { kind, fix } = lesson;
  if (kind === 'fix') return appliesFix(fix, call);
  if (kind === 'order') return fix.first !== undefined && sameShape(call, fix.first);
  if (kind === 'substitute') return fix.substitute !== undefined && sameShape(call, fix.substitute);
  if (kind === 'cheaper') return sorted(fix.variant ?? []).join() === sorted(call.names).join();
  return !ladder(call).includes(lesson.shapeKey);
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

export interface Exclusion {
  readonly lessonId: string;
  readonly program: string;
}

function analogyFailure(
  row: ServedToScore,
  lesson: ScoredLesson,
  outcomes: readonly TaskOutcome[],
) {
  const failed = outcomes.filter(
    (o) =>
      o.taskId === row.taskId &&
      o.status !== 'ok' &&
      o.errorClass === lesson.errorClass &&
      o.callShape.tool === lesson.tool &&
      o.callShape.program !== undefined &&
      o.callShape.program !== lesson.program &&
      o.occurredAt <= row.servedAt,
  );
  return failed.sort(inTime).at(-1);
}

export function analogyExclusions(
  rows: readonly ServedToScore[],
  lessons: readonly ScoredLesson[],
  outcomes: readonly TaskOutcome[],
): Exclusion[] {
  const byId = new Map(lessons.map((l) => [l.id, l]));
  const out: Exclusion[] = [];
  for (const row of rows) {
    const lesson = byId.get(row.lessonId);
    const failure = lesson && analogyFailure(row, lesson, outcomes);
    const program = failure?.callShape.program;
    if (lesson === undefined || program === undefined || row.withheld) continue;
    const here: ScoredLesson = { ...lesson, program };
    const call = nextCall(row, here, outcomes);
    if (call === undefined || call.status === 'ok' || !isFollowed(here, call.callShape)) continue;
    out.push({ lessonId: lesson.id, program });
  }
  return out;
}

export interface SplitBack {
  readonly lessonId: string;
  readonly key: string;
}

export function splitBacks(
  rows: readonly ServedToScore[],
  lessons: readonly ScoredLesson[],
  outcomes: readonly TaskOutcome[],
): SplitBack[] {
  const byId = new Map(lessons.map((l) => [l.id, l]));
  const out: SplitBack[] = [];
  for (const row of rows) {
    const lesson = byId.get(row.lessonId);
    const call = lesson?.rollup === true ? nextCall(row, lesson, outcomes) : undefined;
    if (lesson === undefined || call === undefined) continue;
    const { followed, worked } = scoreOne(row, lesson, call, outcomes).scored;
    const failure = followed && !worked ? failureBefore(row, lesson, outcomes) : undefined;
    const key = failure && keyAt(failure.callShape, 'shape');
    if (key !== undefined && key !== lesson.shapeKey) out.push({ lessonId: lesson.id, key });
  }
  return out;
}
