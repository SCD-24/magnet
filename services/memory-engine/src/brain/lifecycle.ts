import { identityOf } from './candidates.js';
import type { Candidate, LessonFix, LessonKind } from './candidates.js';
import type { Scoring } from './scoring.js';
import { DEFAULT_THRESHOLDS, MS_PER_DAY } from './thresholds.js';
import type { Thresholds } from './thresholds.js';

export type LessonState = 'candidate' | 'active' | 'strong' | 'archived';

export type EvidenceOutcome = 'observed' | 'followed_worked' | 'followed_failed' | 'corrected';

export interface LessonEvidence {
  readonly taskId: string;
  readonly eventId: string;
  readonly outcome: EvidenceOutcome;
  readonly occurredAt: Date;
}

export interface NewEvidence extends LessonEvidence {
  readonly clean: boolean;
}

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

const LADDER: readonly LessonState[] = ['candidate', 'active', 'strong'];

function confirming(e: LessonEvidence): boolean {
  return e.outcome === 'observed' || e.outcome === 'followed_worked';
}

function latest(a: Date | undefined, b: Date): Date {
  return a !== undefined && a > b ? a : b;
}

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

export function applyCorrection(lesson: Lesson, evidence: LessonEvidence): Lesson {
  if (lesson.pinned || lesson.deletedAt !== undefined) return lesson;
  if (lesson.evidence.some((e) => e.eventId === evidence.eventId)) return lesson;
  const state = demoted(lesson.state);
  if (state === lesson.state) return lesson;
  return { ...lesson, state, evidence: [...lesson.evidence, evidence] };
}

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

export interface PausedRow {
  readonly kind: 'tool' | 'program';
  readonly name: string;
  readonly paused: boolean;
  readonly learnFrom: Date | null;
}

export interface PausedGroups {
  readonly tools: ReadonlySet<string>;
  readonly programs: ReadonlySet<string>;
  readonly learnFrom: ReadonlyMap<string, Date>;
}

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

function beforeResume(paused: PausedGroups, c: Candidate): boolean {
  const keys = [`tool:${c.tool}`, ...(c.program === undefined ? [] : [`program:${c.program}`])];
  return keys.some((k) => {
    const from = paused.learnFrom.get(k);
    return from !== undefined && c.evidence.occurredAt < from;
  });
}

export function isPaused(paused: PausedGroups, call: Pick<Lesson, 'tool' | 'program'>): boolean {
  if (paused.tools.has(call.tool)) return true;
  return call.program !== undefined && paused.programs.has(call.program);
}

export interface LearnRun {
  readonly nextId: () => string;
  readonly now: Date;
  readonly paused: PausedGroups;
  readonly thresholds?: Thresholds | undefined;
}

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

export function decay(lesson: Lesson, now: Date, t: Thresholds = DEFAULT_THRESHOLDS): Lesson {
  if (lesson.pinned || lesson.deletedAt !== undefined || lesson.state === 'archived') return lesson;
  const idleMs = now.getTime() - latest(lesson.lastUsed, lesson.lastSeen).getTime();
  return idleMs >= t.archiveAfterDays * MS_PER_DAY ? { ...lesson, state: 'archived' } : lesson;
}
