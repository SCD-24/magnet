/**
 * Weekly threshold tuning (brain spec section 6). From how followed lessons worked and how often
 * before-call advice was wasted, propose at most one threshold step per review, and keep it only
 * when a shadow replay under the proposed thresholds still serves and goes no worse. Pure; no I/O.
 */
import type { Lesson, PausedGroups } from './lifecycle.js';
import { shadowServes } from './shadow.js';
import type { ShadowOutcome } from './shadow.js';
import { MS_PER_DAY, TUNABLE } from './thresholds.js';
import type { Thresholds } from './thresholds.js';

/** Days between two reviews of one user. */
export const TUNE_EVERY_DAYS = 7;
/** Followed uses a review needs before any threshold moves. */
export const MIN_FOLLOWED_USES = 20;

/** Rates in percent, so the comparisons are exact integer arithmetic. */
const PERCENT = 100;
/** Followed lessons should work at least this share of the time. */
const WORKED_TARGET_PCT = 80;
/** Before-call advice should be wasted at most this share of the time. */
const WASTED_TARGET_PCT = 10;
/** No change while a rate is within this many points of its target. */
const NEAR_TARGET_PCT = 5;
/** A threshold is lowered again only when the worked rate is this far above its target. */
const SLACK_PCT = 10;
/** Targets are shown as tenths in the change reason. */
const TENTHS = 10;
/** Values are rounded to hundredths so rate steps never drift. */
const ROUND = 100;
/** Tolerance when comparing replayed bad-outcome rates. */
const EPSILON = 1e-9;

/** One step of each threshold: integers by 1, rates by 0.05, days by 15. */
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

/** Raised in this order when followed lessons work too rarely. */
const ON_LOW_WORKED: readonly Move[] = [
  ['activationTasks', 1],
  ['strongRuns', 1],
  ['strongDays', 1],
  ['demotionFailures', 1],
];
/** Tried in this order when before-call advice is wasted: stricter strong, then retest more. */
const ON_WASTED: readonly Move[] = [
  ['strongRuns', 1],
  ['strongDays', 1],
  ['retestOneIn', -1],
];

/** What one review reads over the last 90 days. */
export interface Review {
  /** Followed uses: lesson_evidence rows followed_worked or followed_failed. */
  readonly followed: number;
  /** Of those, followed_worked. */
  readonly worked: number;
  /** Scored before_call rows of mode on, withheld comparison rows included. */
  readonly beforeCalls: number;
  /** Of those, not followed while the original call worked. */
  readonly wasted: number;
}

/** A brain.threshold row's band and lock. */
export interface ThresholdRow {
  readonly name: string;
  readonly value: number;
  readonly floor: number;
  readonly ceiling: number;
  readonly locked: boolean;
}

/** One tunable as the tuner sees it: its value now, its band, and whether the user locked it. */
export interface Knob {
  readonly name: Name;
  readonly value: number;
  readonly floor: number;
  readonly ceiling: number;
  readonly locked: boolean;
}

/** One proposed step of one threshold, with the reason written to the change log. */
export interface Step {
  readonly name: Name;
  readonly from: number;
  readonly to: number;
  readonly reason: string;
}

/** What the replay needs: lessons, outcomes to replay, paused groups, and the window start. */
export interface ReplayInput {
  readonly lessons: readonly Lesson[];
  readonly outcomes: readonly ShadowOutcome[];
  readonly paused: PausedGroups;
  readonly since: Date;
}

/** A replay's would-have-served count and the mean bad-outcome share of what it served. */
export interface Replay {
  readonly served: number;
  readonly badRate: number;
}

/** Everything one review decides from. */
export interface TuneInput {
  readonly review: Review;
  readonly knobs: readonly Knob[];
  /** Names of thresholds tuned up, most recent first. */
  readonly raised: readonly Name[];
  readonly thresholds: Thresholds;
  readonly replay: ReplayInput;
}

/** A proposed step, both replays, and whether the step is applied. */
export interface Decision {
  readonly step: Step;
  readonly applied: boolean;
  readonly current: Replay;
  readonly proposed: Replay;
}

/**
 * Whether a user is due a review: never reviewed, or last reviewed at least 7 days ago.
 * @param lastTunedAt - brain.job_state.last_tuned_at, or null.
 * @param now - the run's reference time.
 * @returns true when a review runs now.
 */
export function dueForReview(lastTunedAt: Date | null, now: Date): boolean {
  if (lastTunedAt === null) return true;
  return now.getTime() - lastTunedAt.getTime() >= TUNE_EVERY_DAYS * MS_PER_DAY;
}

/**
 * The tunables with their current values, each inside both its TUNABLE band and its stored row's
 * band, and locked when the stored row is.
 * @param t - the user's thresholds as loaded.
 * @param rows - the user's brain.threshold rows.
 * @returns one knob per tunable.
 */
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

/** The knob one step in the direction, clamped into its band; undefined when it has no room. */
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

/**
 * The one step a review proposes, if any. Under 20 followed uses nothing moves. A worked rate more
 * than 0.05 below its target of 0.8 raises the first of activationTasks, strongRuns, strongDays,
 * demotionFailures with room; wasted before-call advice more than 0.05 above its target of 0.1
 * raises strongRuns, else strongDays, else lowers retestOneIn; a worked rate at least 0.1 above its
 * target lowers the most recently raised threshold still above its floor. Locked rows never move,
 * and no step leaves [floor, ceiling].
 * @param review - the review's counts.
 * @param knobs - the tunables from knobsOf().
 * @param raised - names of thresholds tuned up, most recent first.
 * @returns the step, or undefined.
 */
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

/**
 * The thresholds with the step applied.
 * @param t - the thresholds.
 * @param step - the step.
 * @returns a copy with the one threshold moved.
 */
export function withStep(t: Thresholds, step: Step): Thresholds {
  return { ...t, [step.name]: step.to };
}

/** A lesson's bad share: followed failures and corrections over its followed uses and corrections. */
function badShare(lesson: Lesson | undefined, since: Date): number {
  const used = (lesson?.evidence ?? []).filter(
    (e) => e.outcome !== 'observed' && e.occurredAt > since,
  );
  if (used.length === 0) return 0;
  return used.filter((e) => e.outcome !== 'followed_worked').length / used.length;
}

/**
 * Replay the window's outcomes in memory under the thresholds, as shadow mode would (no prior
 * rows, nothing written), and rate what would have been served by its lessons' bad shares.
 * @param input - lessons, outcomes, paused groups and the window start.
 * @param t - the thresholds to replay under.
 * @returns the would-have-served count and the mean bad share.
 */
export function replay(input: ReplayInput, t: Thresholds): Replay {
  const serves = shadowServes(input.lessons, input.outcomes, [], input.paused, t);
  if (serves.length === 0) return { served: 0, badRate: 0 };
  const byId = new Map(input.lessons.map((l) => [l.id, l]));
  const bad = serves.reduce((sum, s) => sum + badShare(byId.get(s.lessonId), input.since), 0);
  return { served: serves.length, badRate: bad / serves.length };
}

/**
 * One review: propose a step, replay under the current and the proposed thresholds, and apply the
 * step only when the replay still serves something and its bad-outcome rate is no worse.
 * @param input - the review's counts, knobs, raise history, thresholds and replay input.
 * @returns the decision, or undefined when no step is proposed.
 */
export function decide(input: TuneInput): Decision | undefined {
  const step = proposeStep(input.review, input.knobs, input.raised);
  if (step === undefined) return undefined;
  const current = replay(input.replay, input.thresholds);
  const proposed = replay(input.replay, withStep(input.thresholds, step));
  const applied = proposed.served > 0 && proposed.badRate <= current.badRate + EPSILON;
  return { step, applied, current, proposed };
}
