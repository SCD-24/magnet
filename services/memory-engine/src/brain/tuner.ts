import type { Lesson, PausedGroups } from './lifecycle.js';
import { shadowServes } from './shadow.js';
import type { ShadowOutcome } from './shadow.js';
import { MS_PER_DAY, TUNABLE } from './thresholds.js';
import type { Thresholds } from './thresholds.js';

export const TUNE_EVERY_DAYS = 7;
export const MIN_FOLLOWED_USES = 20;

const PERCENT = 100;
const WORKED_TARGET_PCT = 80;
const WASTED_TARGET_PCT = 10;
const NEAR_TARGET_PCT = 5;
const SLACK_PCT = 10;
const TENTHS = 10;
const ROUND = 100;
const EPSILON = 1e-9;

const STEP: Thresholds = {
  baseRateMinObservations: 1,
  surpriseSuccessRate: 0.05,
  activationTasks: 1,
  strongRuns: 1,
  strongDays: 1,
  demotionFailures: 1,
  cheaperFactor: 1,
  retestOneIn: 1,
  archiveAfterDays: 15,
};

type Name = keyof Thresholds;
type Move = readonly [name: Name, direction: 1 | -1];

const ON_LOW_WORKED: readonly Move[] = [
  ['activationTasks', 1],
  ['strongRuns', 1],
  ['strongDays', 1],
  ['demotionFailures', 1],
];
const ON_WASTED: readonly Move[] = [
  ['strongRuns', 1],
  ['strongDays', 1],
  ['retestOneIn', -1],
];

export interface Review {
  readonly followed: number;
  readonly worked: number;
  readonly beforeCalls: number;
  readonly wasted: number;
}

export interface ThresholdRow {
  readonly name: string;
  readonly value: number;
  readonly floor: number;
  readonly ceiling: number;
  readonly locked: boolean;
}

export interface Knob {
  readonly name: Name;
  readonly value: number;
  readonly floor: number;
  readonly ceiling: number;
  readonly locked: boolean;
}

export interface Step {
  readonly name: Name;
  readonly from: number;
  readonly to: number;
  readonly reason: string;
}

export interface ReplayInput {
  readonly lessons: readonly Lesson[];
  readonly outcomes: readonly ShadowOutcome[];
  readonly paused: PausedGroups;
  readonly since: Date;
}

export interface Replay {
  readonly served: number;
  readonly badRate: number;
}

export interface TuneInput {
  readonly review: Review;
  readonly knobs: readonly Knob[];
  readonly raised: readonly Name[];
  readonly thresholds: Thresholds;
  readonly replay: ReplayInput;
}

export interface Decision {
  readonly step: Step;
  readonly applied: boolean;
  readonly current: Replay;
  readonly proposed: Replay;
}

export function dueForReview(lastTunedAt: Date | null, now: Date): boolean {
  if (lastTunedAt === null) return true;
  return now.getTime() - lastTunedAt.getTime() >= TUNE_EVERY_DAYS * MS_PER_DAY;
}

export function knobsOf(t: Thresholds, rows: readonly ThresholdRow[]): Knob[] {
  const byName = new Map(rows.map((r) => [r.name, r]));
  return TUNABLE.map(({ name, floor, ceiling }) => {
    const stored = byName.get(name);
    const low = Math.max(floor, stored?.floor ?? floor);
    const high = Math.min(ceiling, stored?.ceiling ?? ceiling);
    return { name, value: t[name], floor: low, ceiling: high, locked: stored?.locked ?? false };
  });
}

const rounded = (v: number): number => Math.round(v * ROUND) / ROUND;
const tenths = (pct: number): string => `${String(pct / TENTHS)}/${String(TENTHS)}`;
const ratio = (n: number, d: number): string => `${String(n)}/${String(d)}`;

function stepOf(k: Knob | undefined, direction: 1 | -1, why: string): Step | undefined {
  if (k === undefined || k.locked) return undefined;
  if (direction === 1 ? k.value >= k.ceiling : k.value <= k.floor) return undefined;
  const to = Math.min(k.ceiling, Math.max(k.floor, rounded(k.value + direction * STEP[k.name])));
  const verb = direction === 1 ? 'raised' : 'lowered';
  const reason = `${why}: ${verb} ${k.name} ${String(k.value)} -> ${String(to)}`;
  return { name: k.name, from: k.value, to, reason };
}

function firstMove(moves: readonly Move[], knobs: Map<Name, Knob>, why: string) {
  for (const [name, direction] of moves) {
    const step = stepOf(knobs.get(name), direction, why);
    if (step !== undefined) return step;
  }
  return undefined;
}

export function proposeStep(
  review: Review,
  knobs: readonly Knob[],
  raised: readonly Name[],
): Step | undefined {
  const { followed, worked, beforeCalls, wasted } = review;
  if (followed < MIN_FOLLOWED_USES) return undefined;
  const byName = new Map(knobs.map((k) => [k.name, k]));
  const workedWhy = `followed lessons worked ${ratio(worked, followed)} (target ${tenths(WORKED_TARGET_PCT)})`;
  if (PERCENT * worked < (WORKED_TARGET_PCT - NEAR_TARGET_PCT) * followed) {
    const step = firstMove(ON_LOW_WORKED, byName, workedWhy);
    if (step !== undefined) return step;
  }
  if (beforeCalls > 0 && PERCENT * wasted > (WASTED_TARGET_PCT + NEAR_TARGET_PCT) * beforeCalls) {
    const why = `before-call advice wasted ${ratio(wasted, beforeCalls)} (target at most ${tenths(WASTED_TARGET_PCT)})`;
    const step = firstMove(ON_WASTED, byName, why);
    if (step !== undefined) return step;
  }
  if (PERCENT * worked < (WORKED_TARGET_PCT + SLACK_PCT) * followed) return undefined;
  return firstMove(
    [...new Set(raised)].map((name) => [name, -1] as const),
    byName,
    workedWhy,
  );
}

export function withStep(t: Thresholds, step: Step): Thresholds {
  return { ...t, [step.name]: step.to };
}

function badShare(lesson: Lesson | undefined, since: Date): number {
  const used = (lesson?.evidence ?? []).filter(
    (e) => e.outcome !== 'observed' && e.occurredAt > since,
  );
  if (used.length === 0) return 0;
  return used.filter((e) => e.outcome !== 'followed_worked').length / used.length;
}

export function replay(input: ReplayInput, t: Thresholds): Replay {
  const serves = shadowServes(input.lessons, input.outcomes, [], input.paused, t);
  if (serves.length === 0) return { served: 0, badRate: 0 };
  const byId = new Map(input.lessons.map((l) => [l.id, l]));
  const bad = serves.reduce((sum, s) => sum + badShare(byId.get(s.lessonId), input.since), 0);
  return { served: serves.length, badRate: bad / serves.length };
}

export function decide(input: TuneInput): Decision | undefined {
  const step = proposeStep(input.review, input.knobs, input.raised);
  if (step === undefined) return undefined;
  const current = replay(input.replay, input.thresholds);
  const proposed = replay(input.replay, withStep(input.thresholds, step));
  const applied = proposed.served > 0 && proposed.badRate <= current.badRate + EPSILON;
  return { step, applied, current, proposed };
}
