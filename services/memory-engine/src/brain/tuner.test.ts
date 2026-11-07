import { describe, expect, it } from 'vitest';
import type { Candidate } from './candidates.js';
import { keyAt } from './keys.js';
import type { CallShape } from './keys.js';
import { absorbCandidates, applyEvidence, pausedGroups } from './lifecycle.js';
import type { Lesson } from './lifecycle.js';
import type { ShadowOutcome } from './shadow.js';
import { DEFAULT_THRESHOLDS, MS_PER_DAY, TUNABLE } from './thresholds.js';
import type { Thresholds } from './thresholds.js';
import { decide, dueForReview, knobsOf, proposeStep, withStep } from './tuner.js';
import type { Review, ThresholdRow } from './tuner.js';

const T0 = Date.parse('2026-03-01T00:00:00Z');
const AGENT = '01AGENT0000000000000000000';
const CLONE: CallShape = { tool: 'shell', program: 'git', subcommand: 'clone', names: ['depth'] };
const CLONE_KEY = keyAt(CLONE, 'shape')!;
const NONE = pausedGroups([]);
const KNOBS = knobsOf(DEFAULT_THRESHOLDS, []);

/** Counts as tuner-run reads them: followed evidence, and scored before-call rows of mode on. */
const review = (followed: number, worked: number, beforeCalls = 0, wasted = 0): Review => ({
  followed,
  worked,
  beforeCalls,
  wasted,
});

/** A brain.threshold row as tuner-run selects it (floor/ceiling as written from TUNABLE). */
function row(name: keyof Thresholds, over: Partial<ThresholdRow> = {}): ThresholdRow {
  const band = TUNABLE.find((t) => t.name === name)!;
  return {
    name,
    value: band.defaultValue,
    floor: band.floor,
    ceiling: band.ceiling,
    locked: false,
    ...over,
  };
}

/** Thresholds as loadThresholds returns them once brain.threshold holds these values. */
const at = (over: Partial<Thresholds>): Thresholds => ({ ...DEFAULT_THRESHOLDS, ...over });

/** A lesson as the lifecycle builds it: one observed candidate per task, a day apart before T0. */
function learned(id: string, tasks: number): Lesson {
  const candidates: Candidate[] = Array.from({ length: tasks }, (_, i) => ({
    ...{ tool: 'shell', program: 'git', subcommand: 'clone', shapeKey: CLONE_KEY },
    ...{ errorClass: 'exit:128', kind: 'fix', fix: { added: [id] } },
    evidence: {
      taskId: `TEACH-${id}-${String(i)}`,
      eventId: `E-${id}-${String(i)}`,
      occurredAt: new Date(T0 - (tasks - i) * MS_PER_DAY),
      clean: true,
    },
  }));
  return absorbCandidates([], candidates, () => id)[0]!;
}

/** The lesson after a followed serve that failed, as applyScores folds it in. */
function followedFailed(l: Lesson): Lesson {
  const occurredAt = new Date(T0 - MS_PER_DAY / 2);
  const evidence = { taskId: `USED-${l.id}`, eventId: `F-${l.id}`, occurredAt };
  return applyEvidence(l, { ...evidence, outcome: 'followed_failed', clean: false });
}

function failure(taskId: string, seq: number): ShadowOutcome {
  return {
    ...{ eventId: `EV${String(seq).padStart(4, '0')}`, taskId, agentId: AGENT, callShape: CLONE },
    ...{
      status: 'error',
      errorClass: 'exit:128',
      taint: [],
      occurredAt: new Date(T0 + seq * 1000),
    },
  };
}

const replayOf = (lessons: Lesson[]) => ({
  lessons,
  outcomes: [failure('T1', 1), failure('T2', 2)],
  paused: NONE,
  since: new Date(T0 - 90 * MS_PER_DAY),
});

describe('proposeStep', () => {
  it('moves nothing under 20 followed uses', () => {
    expect(proposeStep(review(19, 5), KNOBS, [])).toBeUndefined();
  });

  it('moves nothing while the worked rate is within 0.05 of its target', () => {
    expect(proposeStep(review(20, 15), KNOBS, [])).toBeUndefined();
    expect(proposeStep(review(20, 17, 20, 3), KNOBS, [])).toBeUndefined();
  });

  it('raises activationTasks first by one step when followed lessons work too rarely', () => {
    expect(proposeStep(review(20, 12), KNOBS, [])).toEqual({
      name: 'activationTasks',
      from: 2,
      to: 3,
      reason: 'followed lessons worked 12/20 (target 8/10): raised activationTasks 2 -> 3',
    });
  });

  it('skips locked rows and thresholds at their ceiling, in order', () => {
    const rows = [row('activationTasks', { locked: true }), row('strongRuns', { value: 12 })];
    const knobs = knobsOf(at({ strongRuns: 12 }), rows);
    expect(proposeStep(review(20, 12), knobs, [])?.name).toBe('strongDays');
  });

  it('never moves above a ceiling: nothing left to raise means no change', () => {
    const full = at({ activationTasks: 5, strongRuns: 12, strongDays: 7, demotionFailures: 4 });
    expect(proposeStep(review(20, 12), knobsOf(full, []), [])).toBeUndefined();
  });

  it('keeps a stored row band that is narrower than TUNABLE', () => {
    const knobs = knobsOf(at({ activationTasks: 3 }), [row('activationTasks', { ceiling: 3 })]);
    expect(proposeStep(review(20, 12), knobs, [])?.name).toBe('strongRuns');
  });

  it('raises strongRuns, then strongDays, then lowers retestOneIn when before-call advice is wasted', () => {
    const wasted = review(20, 16, 20, 4);
    expect(proposeStep(wasted, KNOBS, [])).toMatchObject({ name: 'strongRuns', from: 5, to: 6 });
    const runsFull = knobsOf(at({ strongRuns: 12 }), []);
    expect(proposeStep(wasted, runsFull, [])).toMatchObject({ name: 'strongDays', to: 4 });
    const bothFull = knobsOf(at({ strongRuns: 12, strongDays: 7 }), []);
    expect(proposeStep(wasted, bothFull, [])).toEqual({
      name: 'retestOneIn',
      from: 10,
      to: 9,
      reason: 'before-call advice wasted 4/20 (target at most 1/10): lowered retestOneIn 10 -> 9',
    });
    const edge = knobsOf(at({ strongRuns: 12, strongDays: 7, retestOneIn: 5 }), []);
    expect(proposeStep(wasted, edge, [])).toBeUndefined();
  });

  it('lowers only after a raise, the most recently raised one, never below its floor', () => {
    const slack = review(20, 19);
    expect(proposeStep(slack, KNOBS, [])).toBeUndefined();
    const raisedTwice = knobsOf(at({ activationTasks: 3, strongRuns: 6 }), []);
    expect(proposeStep(slack, raisedTwice, ['strongRuns', 'activationTasks'])).toEqual({
      name: 'strongRuns',
      from: 6,
      to: 5,
      reason: 'followed lessons worked 19/20 (target 8/10): lowered strongRuns 6 -> 5',
    });
    const backAtFloor = knobsOf(at({ activationTasks: 3 }), []);
    const next = proposeStep(slack, backAtFloor, ['strongRuns', 'activationTasks']);
    expect(next).toMatchObject({ name: 'activationTasks', to: 2 });
    expect(proposeStep(slack, KNOBS, ['strongRuns', 'activationTasks'])).toBeUndefined();
  });

  it('never lowers a locked row', () => {
    const knobs = knobsOf(at({ strongRuns: 6 }), [row('strongRuns', { value: 6, locked: true })]);
    expect(proposeStep(review(20, 19), knobs, ['strongRuns'])).toBeUndefined();
  });
});

describe('withStep', () => {
  it('moves exactly one threshold', () => {
    const step = proposeStep(review(20, 12), KNOBS, [])!;
    expect(withStep(DEFAULT_THRESHOLDS, step)).toEqual(at({ activationTasks: 3 }));
  });
});

describe('dueForReview', () => {
  it('is due with no earlier review or one at least 7 days old', () => {
    const now = new Date(T0);
    expect(dueForReview(null, now)).toBe(true);
    expect(dueForReview(new Date(T0 - 7 * MS_PER_DAY), now)).toBe(true);
    expect(dueForReview(new Date(T0 - 6 * MS_PER_DAY), now)).toBe(false);
  });
});

describe('decide', () => {
  const input = (lessons: Lesson[], r = review(20, 12)) => ({
    review: r,
    knobs: KNOBS,
    raised: [] as const,
    thresholds: DEFAULT_THRESHOLDS,
    replay: replayOf(lessons),
  });

  it('applies a step when the replay still serves and goes no worse', () => {
    const decision = decide(input([learned('THREE', 3)]));
    expect(decision?.applied).toBe(true);
    expect(decision?.proposed.served).toBeGreaterThan(0);
  });

  it('vetoes a step under which nothing would have been served', () => {
    const decision = decide(input([learned('TWO', 2)]));
    expect(decision).toMatchObject({
      applied: false,
      current: { served: 2 },
      proposed: { served: 0 },
    });
  });

  it('vetoes a step that makes the replayed bad-outcome rate worse', () => {
    const good = learned('GOOD', 2);
    const bad = followedFailed(learned('BAD', 3));
    const decision = decide(input([good, bad]));
    expect(decision?.applied).toBe(false);
    expect(decision!.proposed.badRate).toBeGreaterThan(decision!.current.badRate);
  });

  it('proposes nothing when the rules move nothing', () => {
    expect(decide(input([learned('THREE', 3)], review(10, 2)))).toBeUndefined();
  });
});
