import { describe, expect, it } from 'vitest';
import type { Candidate, LessonFix } from './candidates.js';
import { keyAt } from './keys.js';
import type { CallShape } from './keys.js';
import { absorbCandidates, pausedGroups } from './lifecycle.js';
import type { LearnRun, Lesson } from './lifecycle.js';
import { excludes, rollUps } from './rollup.js';
import type { MarkedLesson } from './rollup.js';
import { DEFAULT_THRESHOLDS, MS_PER_DAY } from './thresholds.js';

const T0 = Date.parse('2026-03-01T00:00:00Z');
const EXIT = 'exit:128';
const FIX: LessonFix = { added: ['c'] };
const CLONE_URL: CallShape = { tool: 'shell', program: 'git', subcommand: 'clone', names: ['url'] };
const CLONE_DEPTH: CallShape = { ...CLONE_URL, names: ['depth', 'url'] };
const PUSH: CallShape = { ...CLONE_URL, subcommand: 'push', names: ['force'] };
const PARENT = keyAt(CLONE_URL, 'subcommand')!;

const run = (over: Partial<LearnRun> = {}): LearnRun => ({
  ...{ nextId: () => 'PARENT', now: new Date(T0), paused: pausedGroups([]) },
  ...over,
});

/** An active lesson at a shape learned in two tasks, as the lifecycle builds it. */
function child(id: string, shape: CallShape, over: Partial<Candidate> = {}, clean = true): Lesson {
  const candidates: Candidate[] = [1, 2].map((d) => ({
    ...{ tool: shape.tool, program: shape.program, subcommand: shape.subcommand },
    ...{ shapeKey: keyAt(shape, 'shape')!, errorClass: EXIT, kind: 'fix', fix: FIX, ...over },
    evidence: {
      ...{ taskId: `${id}-T${String(d)}`, eventId: `${id}-E${String(d)}`, clean },
      occurredAt: new Date(T0 - d * MS_PER_DAY),
    },
  }));
  return absorbCandidates([], candidates, () => id)[0]!;
}

describe('rollUps', () => {
  it('two children with the same fix roll up into one parent at their common key', () => {
    const out = rollUps([child('A', CLONE_URL), child('B', CLONE_DEPTH)], run());
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      ...{ id: 'PARENT', shapeKey: PARENT, rollup: true, excludedKeys: [], state: 'active' },
      ...{ tool: 'shell', program: 'git', subcommand: 'clone', errorClass: EXIT, kind: 'fix' },
      ...{ fix: FIX, cleanEvidence: true, tasksSeen: 4, pinned: false },
    });
    expect(new Set(out[0]!.evidence.map((e) => e.taskId))).toEqual(
      new Set(['A-T1', 'A-T2', 'B-T1', 'B-T2']),
    );
  });

  it('rolls up only at the nearest common key, never across programs', () => {
    const three = [child('A', CLONE_URL), child('B', CLONE_DEPTH), child('C', PUSH)];
    const keys = rollUps(three, run()).map((l) => l.shapeKey);
    expect(keys.sort()).toEqual([PARENT, keyAt(CLONE_URL, 'program')!].sort());
    const curl: CallShape = { tool: 'shell', program: 'curl', names: ['url'] };
    expect(rollUps([child('A', CLONE_URL), child('D', curl)], run())).toEqual([]);
  });

  it('a different fix, error class or kind rolls up nothing', () => {
    const a = child('A', CLONE_URL);
    expect(rollUps([a, child('B', CLONE_DEPTH, { fix: { added: ['z'] } })], run())).toEqual([]);
    expect(rollUps([a, child('B', CLONE_DEPTH, { errorClass: 'exit:1' })], run())).toEqual([]);
    expect(rollUps([a, child('B', CLONE_DEPTH, { kind: 'dead_end' })], run())).toEqual([]);
  });

  it('only active or strong, live members count', () => {
    const a = child('A', CLONE_URL);
    for (const over of [{ state: 'candidate' }, { state: 'archived' }, { deletedAt: new Date() }]) {
      expect(rollUps([a, { ...child('B', CLONE_DEPTH), ...over } as Lesson], run())).toEqual([]);
    }
    const paused = pausedGroups([{ kind: 'program', name: 'git', paused: true, learnFrom: null }]);
    expect(rollUps([a, child('B', CLONE_DEPTH)], run({ paused }))).toEqual([]);
  });

  it('is clean only when every member is, and a candidate below the activation tasks', () => {
    const mixed = rollUps([child('A', CLONE_URL), child('B', CLONE_DEPTH, {}, false)], run());
    expect(mixed[0]?.cleanEvidence).toBe(false);
    const thresholds = { ...DEFAULT_THRESHOLDS, activationTasks: 5 };
    const members = [child('A', CLONE_URL), child('B', CLONE_DEPTH)];
    expect(rollUps(members, run({ thresholds }))[0]?.state).toBe('candidate');
  });

  it('never recreates a deleted or pinned parent, and leaves an unchanged parent alone', () => {
    const members = [child('A', CLONE_URL), child('B', CLONE_DEPTH)];
    const parent = rollUps(members, run())[0]!;
    expect(rollUps([...members, { ...parent, deletedAt: new Date(T0) }], run())).toEqual([]);
    expect(rollUps([...members, { ...parent, pinned: true, state: 'archived' }], run())).toEqual(
      [],
    );
    expect(rollUps([...members, parent], run())).toEqual([]);
  });

  it('grows an existing parent with new member evidence', () => {
    const parent = rollUps([child('A', CLONE_URL), child('B', CLONE_DEPTH)], run())[0]!;
    const third = child('C', { ...CLONE_URL, names: ['branch'] });
    const out = rollUps([child('A', CLONE_URL), child('B', CLONE_DEPTH), third, parent], run());
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: 'PARENT', tasksSeen: 6 });
  });
});

describe('excludes', () => {
  it('skips a roll-up for a key split back out of it, and never a plain lesson', () => {
    const key = keyAt(CLONE_URL, 'shape')!;
    const base = child('A', CLONE_URL);
    const marked: MarkedLesson = { ...base, rollup: true, excludedKeys: [key] };
    expect(excludes(marked, key)).toBe(true);
    expect(excludes(marked, keyAt(CLONE_DEPTH, 'shape')!)).toBe(false);
    expect(excludes({ ...marked, rollup: false }, key)).toBe(false);
    expect(excludes(base, key)).toBe(false);
  });
});
