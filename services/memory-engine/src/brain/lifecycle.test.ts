import { describe, expect, it } from 'vitest';
import type { Candidate } from './candidates.js';
import {
  absorbCandidates,
  applyEvidence,
  applyScores,
  decay,
  isPaused,
  lessonFromCandidate,
  nextLessons,
  pausedGroups,
} from './lifecycle.js';
import type { EvidenceOutcome, Lesson, NewEvidence } from './lifecycle.js';
import { keyAt } from './keys.js';
import type { ScoredServe } from './scoring.js';
import { DEFAULT_THRESHOLDS } from './thresholds.js';

const TOOL = 'computer@1:exec';
const DAY = 86_400_000;
const T0 = new Date('2026-11-01T09:00:00Z');
const ulidOf = (n: number): string => `01JD${String(n).padStart(22, '0')}`;
const shapeKey = keyAt({ tool: TOOL, program: 'git', subcommand: 'clone', names: [] }, 'shape')!;

/** A fix candidate as extractCandidates yields it for `git clone` fixed by `-c http.proxy`. */
function candidate(taskN: number, dayOffset = 0, clean = false): Candidate {
  return {
    kind: 'fix',
    tool: TOOL,
    program: 'git',
    subcommand: 'clone',
    shapeKey,
    errorClass: 'exit:128',
    fix: { added: ['-c', 'http.proxy'], removed: [] },
    evidence: {
      taskId: ulidOf(9_000 + taskN),
      eventId: ulidOf(taskN),
      occurredAt: new Date(T0.getTime() + dayOffset * DAY),
      clean,
    },
  };
}

function ev(n: number, outcome: EvidenceOutcome, dayOffset = 0, clean = false): NewEvidence {
  const occurredAt = new Date(T0.getTime() + dayOffset * DAY);
  return { taskId: ulidOf(9_000 + n), eventId: ulidOf(n), outcome, occurredAt, clean };
}

const apply = (lesson: Lesson, items: NewEvidence[]): Lesson =>
  items.reduce((l, e) => applyEvidence(l, e), lesson);
const ids = (): (() => string) => {
  let n = 100;
  return () => ulidOf((n += 1));
};

describe('lessonFromCandidate', () => {
  it('starts as a candidate holding the one observation', () => {
    const lesson = lessonFromCandidate(ulidOf(1), candidate(1));
    expect(lesson).toMatchObject({
      state: 'candidate',
      tasksSeen: 1,
      worked: 1,
      failed: 0,
      pinned: false,
    });
    expect(lesson.evidence).toHaveLength(1);
    expect(lesson.firstSeen).toEqual(T0);
  });
});

describe('absorbCandidates', () => {
  it('two runs that differ only in values merge into one lesson, active at 2 tasks', () => {
    const out = absorbCandidates([], [candidate(1), candidate(2, 1)], ids());
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ state: 'active', tasksSeen: 2, id: ulidOf(101) });
  });

  it('adds new evidence to an existing lesson with the same identity', () => {
    const [known] = absorbCandidates([], [candidate(1)], ids());
    const out = absorbCandidates([known!], [candidate(2)], ids());
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: known!.id, tasksSeen: 2, state: 'active' });
  });

  it('never recreates a tombstoned lesson', () => {
    const [known] = absorbCandidates([], [candidate(1)], ids());
    const deleted = { ...known!, deletedAt: new Date(T0.getTime() + DAY) };
    const out = absorbCandidates([deleted], [candidate(2), candidate(3)], ids());
    expect(out).toEqual([deleted]);
  });
});

describe('applyEvidence', () => {
  const start = (): Lesson => lessonFromCandidate(ulidOf(1), candidate(1));

  it('stays a candidate while every run is from one task', () => {
    const lesson = applyEvidence(start(), { ...ev(2, 'observed'), taskId: ulidOf(9_001) });
    expect(lesson).toMatchObject({ state: 'candidate', tasksSeen: 1, worked: 2 });
  });

  it('is strong at 5 confirming runs over at least 3 days', () => {
    const lesson = apply(start(), [
      ev(2, 'observed', 1),
      ev(3, 'followed_worked', 2),
      ev(4, 'observed', 2),
      ev(5, 'observed', 2),
    ]);
    expect(lesson).toMatchObject({ state: 'strong', worked: 5, tasksSeen: 5 });
    expect(lesson.lastUsed).toEqual(new Date(T0.getTime() + 2 * DAY));
  });

  it('is only active at 5 runs spread over 2 days', () => {
    const lesson = apply(start(), [
      ev(2, 'observed', 1),
      ev(3, 'observed', 1),
      ev(4, 'observed'),
      ev(5, 'observed'),
    ]);
    expect(lesson.state).toBe('active');
  });

  it('ignores evidence it already holds, so a re-run changes nothing', () => {
    const once = applyEvidence(start(), ev(2, 'observed'));
    expect(applyEvidence(once, ev(2, 'observed'))).toBe(once);
  });

  it('demotes one state after 2 followed failures in a row', () => {
    const strong = apply(start(), [
      ev(2, 'observed', 1),
      ev(3, 'observed', 2),
      ev(4, 'observed', 2),
      ev(5, 'observed', 2),
    ]);
    const once = applyEvidence(strong, ev(6, 'followed_failed', 3));
    expect(once).toMatchObject({ state: 'strong', failedInRow: 1, failed: 1 });
    const twice = applyEvidence(once, ev(7, 'followed_failed', 3));
    expect(twice).toMatchObject({ state: 'active', failedInRow: 0, failed: 2 });
  });

  it('a success between followed failures resets the count', () => {
    const active = apply(start(), [ev(2, 'observed')]);
    const lesson = apply(active, [
      ev(3, 'followed_failed'),
      ev(4, 'followed_worked'),
      ev(5, 'followed_failed'),
    ]);
    expect(lesson).toMatchObject({ state: 'active', failedInRow: 1 });
  });

  it('never demotes a pinned lesson', () => {
    const pinned = { ...apply(start(), [ev(2, 'observed')]), pinned: true };
    const lesson = apply(pinned, [
      ev(3, 'followed_failed'),
      ev(4, 'followed_failed'),
      ev(5, 'followed_failed'),
    ]);
    expect(lesson).toMatchObject({ state: 'active', failedInRow: 3, pinned: true });
  });

  it('leaves a tombstoned lesson untouched', () => {
    const deleted = { ...start(), deletedAt: T0 };
    expect(applyEvidence(deleted, ev(2, 'observed'))).toBe(deleted);
  });

  it('derives clean evidence from empty taint, and keeps it once seen', () => {
    const tainted = applyEvidence(start(), ev(2, 'observed'));
    expect(tainted.cleanEvidence).toBe(false);
    const clean = applyEvidence(tainted, ev(3, 'observed', 0, true));
    expect(clean.cleanEvidence).toBe(true);
    expect(applyEvidence(clean, ev(4, 'observed')).cleanEvidence).toBe(true);
    expect(lessonFromCandidate(ulidOf(1), candidate(1, 0, true)).cleanEvidence).toBe(true);
  });

  it("follows the user's thresholds: 3 activation tasks keep 2 tasks a candidate", () => {
    const t = { ...DEFAULT_THRESHOLDS, activationTasks: 3 };
    expect(applyEvidence(start(), ev(2, 'observed')).state).toBe('active');
    expect(applyEvidence(start(), ev(2, 'observed'), t).state).toBe('candidate');
    expect(
      applyEvidence(applyEvidence(start(), ev(2, 'observed'), t), ev(3, 'observed'), t).state,
    ).toBe('active');
  });

  it('revives an archived lesson on new evidence', () => {
    const archived: Lesson = { ...apply(start(), [ev(2, 'observed')]), state: 'archived' };
    expect(applyEvidence(archived, ev(3, 'observed', 70)).state).toBe('active');
  });
});

describe('decay', () => {
  const active = (): Lesson =>
    apply(lessonFromCandidate(ulidOf(1), candidate(1)), [ev(2, 'observed')]);
  const at = (days: number): Date => new Date(T0.getTime() + days * DAY);

  it('archives a lesson unused for 60 days', () => {
    expect(decay(active(), at(59)).state).toBe('active');
    expect(decay(active(), at(60)).state).toBe('archived');
  });

  it('counts the last use, not only the last observation', () => {
    const used = { ...active(), lastUsed: at(30) };
    expect(decay(used, at(60)).state).toBe('active');
    expect(decay(used, at(90)).state).toBe('archived');
  });

  it('never decays a pinned lesson', () => {
    const pinned = { ...active(), pinned: true };
    expect(decay(pinned, at(365))).toBe(pinned);
  });

  it('leaves a tombstoned lesson untouched', () => {
    const deleted = { ...active(), deletedAt: at(1) };
    expect(decay(deleted, at(365))).toBe(deleted);
  });
});

describe('paused groups', () => {
  const none = pausedGroups([]);
  const row = (kind: 'tool' | 'program', name: string, learnFrom: Date | null = null) => ({
    ...{ kind, name, paused: learnFrom === null, learnFrom },
  });
  const git = pausedGroups([row('program', 'git')]);
  const run = (paused = none, days = 0) => ({
    nextId: ids(),
    now: new Date(T0.getTime() + days * DAY),
    paused,
  });

  it('matches a lesson by its tool group or its program group', () => {
    expect(isPaused(git, { tool: TOOL, program: 'git' })).toBe(true);
    expect(isPaused(git, { tool: TOOL, program: 'curl' })).toBe(false);
    expect(isPaused(git, { tool: TOOL })).toBe(false);
    expect(isPaused(pausedGroups([row('tool', TOOL)]), { tool: TOOL })).toBe(true);
    expect(isPaused(pausedGroups([row('tool', TOOL, T0)]), { tool: TOOL })).toBe(false);
    expect(isPaused(none, { tool: TOOL, program: 'git' })).toBe(false);
  });

  it('starts no lesson for a candidate of a paused group', () => {
    expect(nextLessons([], [candidate(1), candidate(2, 1)], run(git))).toEqual([]);
  });

  it('keeps a paused lesson exactly as stored: no evidence, no promotion, no revival', () => {
    const [known] = nextLessons([], [candidate(1)], run());
    const archived: Lesson = { ...known!, state: 'archived' };
    const out = nextLessons([archived], [candidate(2), candidate(3, 1)], run(git, 1));
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(archived);
  });

  it('never archives a paused lesson that went unused', () => {
    const [known] = nextLessons([], [candidate(1)], run());
    expect(nextLessons([known!], [], run(git, 365))[0]).toBe(known);
    expect(nextLessons([known!], [], run(none, 365))[0]?.state).toBe('archived');
  });

  it('learns again once the group is resumed', () => {
    const [known] = nextLessons([], [candidate(1)], run());
    const out = nextLessons([known!], [candidate(2)], run(none));
    expect(out[0]).toMatchObject({ id: known!.id, tasksSeen: 2, state: 'active' });
  });

  it('after a resume learns only from outcomes dated from the resume on', () => {
    const [known] = nextLessons([], [candidate(1)], run());
    for (const kind of ['tool', 'program'] as const) {
      const resumed = pausedGroups([
        row(kind, kind === 'tool' ? TOOL : 'git', new Date(T0.getTime() + DAY)),
      ]);
      const out = nextLessons([known!], [candidate(2), candidate(3, 1)], run(resumed, 1));
      expect(out[0]?.evidence.map((e) => e.eventId)).toEqual([ulidOf(1), ulidOf(3)]);
      expect(nextLessons([], [candidate(2)], run(resumed, 1))).toEqual([]);
    }
  });
});

describe('applyScores', () => {
  const active = (): Lesson =>
    apply(lessonFromCandidate(ulidOf(1), candidate(1)), [ev(2, 'observed')]);
  const NO_PAUSE = pausedGroups([]);
  const serve = (n: number, followed: boolean, worked: boolean): ScoredServe => ({
    ...{ servedId: ulidOf(500 + n), lessonId: ulidOf(1), taskId: ulidOf(9_000 + n) },
    ...{ followed, worked, eventId: ulidOf(n), occurredAt: new Date(T0.getTime() + n * DAY) },
  });
  const run = (scored: ScoredServe[], lessons: Lesson[] = [active()]) =>
    applyScores(lessons, { scored, alternatives: [] }, NO_PAUSE, ids())[0]!;

  it('followed and worked counts for the lesson', () => {
    expect(run([serve(3, true, true)])).toMatchObject({ worked: 3, failed: 0, failedInRow: 0 });
  });

  it('followed and failed counts against it, and one failure does not demote', () => {
    expect(run([serve(3, true, false)])).toMatchObject({
      state: 'active',
      failed: 1,
      failedInRow: 1,
    });
  });

  it('2 followed failures in a row demote the lesson, whatever order they arrive in', () => {
    const lesson = run([serve(4, true, false), serve(3, true, false)]);
    expect(lesson).toMatchObject({ state: 'candidate', failed: 2, failedInRow: 0 });
  });

  it('a serve that was not followed teaches the lesson nothing', () => {
    const before = active();
    expect(run([serve(3, false, true), serve(4, false, false)], [before])).toBe(before);
  });

  it('skips a paused lesson, and absorbs an alternative as a candidate', () => {
    const before = active();
    const paused = pausedGroups([{ kind: 'tool', name: TOOL, paused: true, learnFrom: null }]);
    const scoring = { scored: [serve(3, true, false)], alternatives: [] };
    expect(applyScores([before], scoring, paused, ids())).toEqual([before]);
    const alternative = { ...candidate(7), fix: { added: ['z'], removed: [] } };
    const out = applyScores([before], { scored: [], alternatives: [alternative] }, NO_PAUSE, ids());
    expect(out.map((l) => l.state)).toEqual(['active', 'candidate']);
  });
});
