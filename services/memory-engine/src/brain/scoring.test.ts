import { describe, expect, it } from 'vitest';
import type { TaskOutcome } from './candidates.js';
import { keyAt } from './keys.js';
import type { CallShape } from './keys.js';
import { analogyExclusions, isFollowed, scoreServes, splitBacks } from './scoring.js';
import type { ScoredLesson, ServedToScore } from './scoring.js';

const TOOL = 'shell';
const T0 = new Date('2026-11-01T09:00:00Z');
const MINUTE = 60_000;
const at = (minutes: number): Date => new Date(T0.getTime() + minutes * MINUTE);
const ulidOf = (n: number): string => `01JD${String(n).padStart(22, '0')}`;
const FAIL: CallShape = { tool: TOOL, program: 'git', subcommand: 'clone', names: ['url'] };
const WITH_C: CallShape = { ...FAIL, names: ['c', 'url'] };
const WITH_Z: CallShape = { ...FAIL, names: ['url', 'z'] };
const TASK = ulidOf(9_000);

const lesson: ScoredLesson = {
  ...{ id: ulidOf(1), tool: TOOL, program: 'git', errorClass: 'exit:128' },
  ...{ shapeKey: keyAt(FAIL, 'shape')!, kind: 'fix', fix: { added: ['c'], removed: [] } },
};

function call(n: number, shape: CallShape, status: 'ok' | 'error', minutes: number): TaskOutcome {
  return {
    ...{ eventId: ulidOf(n), taskId: TASK, callShape: shape, status, occurredAt: at(minutes) },
    ...{ errorClass: status === 'ok' ? '' : 'exit:128', taint: [] },
  };
}

const served = (withheld = false): ServedToScore => ({
  ...{ id: ulidOf(50), taskId: TASK, lessonId: lesson.id, withheld },
  servedAt: at(1),
});
const failure = call(10, FAIL, 'error', 0);
const score = (next: TaskOutcome, row = served()) => scoreServes([row], [lesson], [failure, next]);

describe('scoreServes', () => {
  it('followed and worked: the next call adds the fix names and succeeds', () => {
    const { scored, alternatives } = score(call(11, WITH_C, 'ok', 2));
    expect(scored).toEqual([
      expect.objectContaining({ servedId: ulidOf(50), followed: true, worked: true }),
    ]);
    expect(scored[0]?.eventId).toBe(ulidOf(11));
    expect(alternatives).toEqual([]);
  });

  it('followed and failed: the next call matches the fix and fails', () => {
    const { scored, alternatives } = score(call(11, WITH_C, 'error', 2));
    expect(scored[0]).toMatchObject({ followed: true, worked: false });
    expect(alternatives).toEqual([]);
  });

  it('not followed and worked: a different fix yields a candidate alternative', () => {
    const { scored, alternatives } = score(call(11, WITH_Z, 'ok', 2));
    expect(scored[0]).toMatchObject({ followed: false, worked: true });
    expect(alternatives).toHaveLength(1);
    expect(alternatives[0]).toMatchObject({
      ...{ kind: 'fix', shapeKey: lesson.shapeKey, errorClass: 'exit:128', tool: TOOL },
      ...{ fix: { added: ['z'], removed: [] }, evidence: { eventId: ulidOf(11), clean: true } },
    });
  });

  it('not followed and failed yields neither evidence for the lesson nor an alternative', () => {
    const { scored, alternatives } = score(call(11, WITH_Z, 'error', 2));
    expect(scored[0]).toMatchObject({ followed: false, worked: false });
    expect(alternatives).toEqual([]);
  });

  it('a withheld lesson is never followed and yields no alternative', () => {
    const { scored, alternatives } = score(call(11, WITH_C, 'ok', 2), served(true));
    expect(scored[0]).toMatchObject({ followed: false, worked: true });
    expect(alternatives).toEqual([]);
  });

  it('a swap to another program is an alternative of kind substitute', () => {
    const swapped: CallShape = { tool: TOOL, program: 'curl', names: ['o'] };
    const order = { ...lesson, kind: 'order' as const, fix: { first: FAIL } };
    const { alternatives } = scoreServes(
      [served()],
      [order],
      [failure, call(11, swapped, 'ok', 2)],
    );
    expect(alternatives[0]).toMatchObject({ kind: 'substitute', fix: { substitute: swapped } });
  });

  it('leaves a row with no later call of its kind unscored, and ignores earlier and other tasks', () => {
    const other = { ...call(12, WITH_C, 'ok', 2), taskId: ulidOf(9_001) };
    const before = call(13, WITH_C, 'ok', 0);
    const elsewhere = call(14, { ...WITH_C, program: 'ls' }, 'ok', 2);
    expect(scoreServes([served()], [lesson], [failure, other, before, elsewhere]).scored).toEqual(
      [],
    );
  });

  it('scores against the first call after the serve', () => {
    const { scored } = scoreServes(
      [served()],
      [lesson],
      [failure, call(12, WITH_C, 'ok', 5), call(11, WITH_Z, 'error', 2)],
    );
    expect(scored[0]).toMatchObject({ followed: false, worked: false, eventId: ulidOf(11) });
  });

  it('drops an alternative that weakens a safety check', () => {
    const insecure = { ...FAIL, names: ['insecure', 'url'] };
    expect(score(call(11, insecure, 'ok', 2)).alternatives).toEqual([]);
  });
});

describe('isFollowed', () => {
  it('a fix needs its added names, none of its removed names and its subcommand', () => {
    const fix = { ...lesson, fix: { added: ['c'], removed: ['url'], subcommand: 'fetch' } };
    const ok: CallShape = { ...FAIL, subcommand: 'fetch', names: ['c'] };
    expect(isFollowed(fix, ok)).toBe(true);
    expect(isFollowed(fix, { ...ok, names: ['c', 'url'] })).toBe(false);
    expect(isFollowed(fix, { ...ok, subcommand: 'clone' })).toBe(false);
  });

  it('a cheaper way is the variant names, in any order', () => {
    const cheaper = { ...lesson, kind: 'cheaper' as const, fix: { variant: ['a', 'b'] } };
    expect(isFollowed(cheaper, { ...FAIL, names: ['b', 'a'] })).toBe(true);
    expect(isFollowed(cheaper, { ...FAIL, names: ['a'] })).toBe(false);
  });

  it('a dead end is followed by any call of another shape', () => {
    const dead = { ...lesson, kind: 'dead_end' as const, fix: {} };
    expect(isFollowed(dead, FAIL)).toBe(false);
    expect(isFollowed(dead, WITH_C)).toBe(true);
  });
});

describe('analogyExclusions', () => {
  // The member lesson is git's; the analogy was served after hg failed with the same error class.
  const HG: CallShape = { ...FAIL, program: 'hg' };
  const hgFailure = call(20, HG, 'error', 0);
  const exclude = (next: TaskOutcome, row = served()) =>
    analogyExclusions([row], [lesson], [hgFailure, next]);

  it('followed and failed excludes the current program from the link', () => {
    expect(exclude(call(21, { ...HG, names: ['c', 'url'] }, 'error', 2))).toEqual([
      { lessonId: lesson.id, program: 'hg' },
    ]);
  });

  it('worked, not followed, withheld or no later call of that program excludes nothing', () => {
    expect(exclude(call(21, { ...HG, names: ['c', 'url'] }, 'ok', 2))).toEqual([]);
    expect(exclude(call(21, { ...HG, names: ['url', 'z'] }, 'error', 2))).toEqual([]);
    expect(exclude(call(21, { ...HG, names: ['c', 'url'] }, 'error', 2), served(true))).toEqual([]);
    expect(exclude(call(21, WITH_C, 'error', 2))).toEqual([]);
  });
});

describe('splitBacks', () => {
  const parent: ScoredLesson = { ...lesson, shapeKey: keyAt(FAIL, 'subcommand')!, rollup: true };
  const split = (next: TaskOutcome, l = parent) =>
    splitBacks([{ ...served(), lessonId: l.id }], [l], [failure, next]);

  it('a roll-up followed and failed is split back out of the failing call key', () => {
    expect(split(call(11, WITH_C, 'error', 2))).toEqual([
      { lessonId: parent.id, key: keyAt(FAIL, 'shape') },
    ]);
  });

  it('splits nothing when it worked, was not followed, or is not a roll-up', () => {
    expect(split(call(11, WITH_C, 'ok', 2))).toEqual([]);
    expect(split(call(11, WITH_Z, 'error', 2))).toEqual([]);
    expect(split(call(11, WITH_C, 'error', 2), { ...parent, rollup: false })).toEqual([]);
  });

  it('a roll-up dead end is followed only by a call outside its key', () => {
    const dead = { ...parent, kind: 'dead_end' as const, fix: {} };
    expect(isFollowed(dead, WITH_C)).toBe(false);
    expect(isFollowed(dead, { ...FAIL, subcommand: 'fetch' })).toBe(true);
  });
});
