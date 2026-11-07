import { describe, expect, it } from 'vitest';
import type { Candidate, LessonFix } from './candidates.js';
import { keyAt } from './keys.js';
import type { CallShape } from './keys.js';
import { absorbCandidates, pausedGroups } from './lifecycle.js';
import type { Lesson } from './lifecycle.js';
import type { MarkedLesson } from './rollup.js';
import { MAX_LESSONS_PER_BLOCK, shadowServes } from './shadow.js';
import type { ShadowOutcome } from './shadow.js';
import { ARCHIVE_AFTER_DAYS, MS_PER_DAY } from './thresholds.js';

const T0 = Date.parse('2026-03-01T00:00:00Z');
const AGENT = '01AGENT0000000000000000000';
const CLONE: CallShape = { tool: 'shell', program: 'git', subcommand: 'clone', names: ['depth'] };
const CLONE_KEY = keyAt(CLONE, 'shape')!;
const EXIT = 'exit:128';
const NONE = pausedGroups([]);

/** One observation a lesson rests on: the task and when it was seen. */
type Run = readonly [taskId: string, at: number];
/** Two tasks before T0: enough for active, not for strong. */
const ACTIVE_RUNS: readonly Run[] = [
  ['TEACH', T0 - 2 * MS_PER_DAY],
  ['TEACH2', T0 - MS_PER_DAY],
];
/** Five runs over five days before T0: strong. */
const STRONG_RUNS: readonly Run[] = [1, 2, 3, 4, 5].map((d) => [
  `TEACH${String(d)}`,
  T0 - d * MS_PER_DAY,
]);

/** A lesson as the lifecycle builds it from its candidates (one per run, same identity). */
function learned(id: string, runs: readonly Run[], fix: LessonFix = { added: ['c'] }): Lesson {
  const candidates: Candidate[] = runs.map(([taskId, at], i) => ({
    ...{ tool: 'shell', program: 'git', subcommand: 'clone', shapeKey: CLONE_KEY },
    ...{ errorClass: EXIT, kind: 'fix', fix },
    evidence: { taskId, eventId: `E-${id}-${String(i)}`, occurredAt: new Date(at), clean: true },
  }));
  return absorbCandidates([], candidates, () => id)[0]!;
}

function lesson(id: string, over: Partial<MarkedLesson> = {}, runs = ACTIVE_RUNS): MarkedLesson {
  return { ...learned(id, runs, { added: [id] }), ...over };
}

let seq = 0;
function outcome(
  taskId: string,
  status: ShadowOutcome['status'],
  over: Partial<ShadowOutcome> = {},
) {
  seq += 1;
  const o: ShadowOutcome = {
    eventId: `EV${String(seq).padStart(4, '0')}`,
    taskId,
    agentId: AGENT,
    callShape: CLONE,
    status,
    errorClass: status === 'ok' ? 'ok' : EXIT,
    taint: ['web'],
    occurredAt: new Date(T0 + seq * 1000),
    ...over,
  };
  return o;
}

const ids = (serves: ReturnType<typeof shadowServes>): string[] =>
  serves.map((s) => `${s.stage}:${s.lessonId}`);

describe('shadowServes', () => {
  it('records an active lesson after a matching error, at the time of the error', () => {
    const fail = outcome('T1', 'error');
    const serves = shadowServes([lesson('L1')], [fail], [], NONE);
    expect(serves).toEqual([
      {
        lessonId: 'L1',
        agentId: AGENT,
        taskId: 'T1',
        stage: 'after_error',
        servedAt: fail.occurredAt,
      },
    ]);
  });

  it('skips candidates, lessons archived by then, deleted ones, other keys and error classes', () => {
    const idle = T0 - (ARCHIVE_AFTER_DAYS + 1) * MS_PER_DAY;
    const lessons = [
      lesson('CAND', {}, [['TEACH', T0 - MS_PER_DAY]]),
      lesson('ARCH', {}, [
        ['TEACH', idle - MS_PER_DAY],
        ['TEACH2', idle],
      ]),
      lesson('DEL', { deletedAt: new Date(T0) }),
      lesson('KEY', { shapeKey: 'other' }),
      lesson('CLS', { errorClass: 'exit:1' }),
    ];
    expect(shadowServes(lessons, [outcome('T1', 'error')], [], NONE)).toEqual([]);
  });

  it('judges a call by the evidence dated before it, never by what was learned later', () => {
    const at = (s: number): Date => new Date(T0 + s * 1000);
    const later = lesson('L1', {}, [
      ['TEACH', at(10).getTime()],
      ['TEACH2', at(20).getTime()],
    ]);
    const calls = ['T1', 'T2', 'T3'].map((t, i) =>
      outcome(t, 'error', { occurredAt: at([5, 15, 20][i]!) }),
    );
    expect(shadowServes([later], calls, [], NONE)).toEqual([]);
    const after = outcome('T4', 'error', { occurredAt: at(21) });
    expect(ids(shadowServes([later], [after], [], NONE))).toEqual(['after_error:L1']);
  });

  it('serves before the call only lessons that were strong by then', () => {
    const strong = lesson('ST', {}, STRONG_RUNS);
    const early = outcome('T1', 'error', { occurredAt: new Date(T0 - 2.5 * MS_PER_DAY) });
    expect(ids(shadowServes([strong], [early], [], NONE))).toEqual(['after_error:ST']);
  });

  it('serves at most two lessons per error, best record first, and never twice in a task', () => {
    const lessons = [
      lesson('LOW', { worked: 2 }),
      lesson('TOP', { worked: 9 }),
      lesson('MID', { worked: 5 }),
    ];
    const run = [outcome('T1', 'error'), outcome('T1', 'error')];
    const serves = shadowServes(lessons, run, [], NONE);
    expect(MAX_LESSONS_PER_BLOCK).toBe(2);
    expect(ids(serves)).toEqual(['after_error:TOP', 'after_error:MID', 'after_error:LOW']);
  });

  it('adds nothing when the same error is replayed over what an earlier run served', () => {
    const lessons = ['L1', 'L2', 'L3'].map((id) => lesson(id));
    const fail = outcome('T1', 'error');
    const first = shadowServes(lessons, [fail], [], NONE);
    expect(ids(first)).toEqual(['after_error:L1', 'after_error:L2']);
    expect(shadowServes(lessons, [fail], first, NONE)).toEqual([]);
  });

  it('serves a strong lesson before the call, once per call kind per task', () => {
    const strong = lesson('ST', {}, STRONG_RUNS);
    const run = [outcome('T1', 'ok'), outcome('T1', 'ok')];
    expect(ids(shadowServes([strong], run, [], NONE))).toEqual(['before_call:ST']);
  });

  it('keeps once per call kind per task across runs', () => {
    const strong = ['ST1', 'ST2', 'ST3'].map((id) => lesson(id, {}, STRONG_RUNS));
    const first = shadowServes(strong, [outcome('T1', 'ok')], [], NONE);
    expect(ids(first)).toEqual(['before_call:ST1', 'before_call:ST2']);
    expect(shadowServes(strong, [outcome('T1', 'ok')], first, NONE)).toEqual([]);
  });

  it('serves tainted-only lessons into tainted tasks only, pinned ones anywhere', () => {
    const dirty = lesson('DIRTY', { cleanEvidence: false });
    const pinned = lesson('PIN', { cleanEvidence: false, pinned: true });
    const clean = outcome('T1', 'error', { taint: [] });
    expect(ids(shadowServes([dirty, pinned], [clean], [], NONE))).toEqual(['after_error:PIN']);
  });

  it('does not serve a lesson in a task it was learned from or already served in', () => {
    const taught = outcome('TEACH', 'error');
    const again = outcome('T2', 'error');
    const prior = [
      { taskId: 'T2', lessonId: 'L1', stage: 'after_error' as const, servedAt: new Date(T0) },
    ];
    expect(shadowServes([lesson('L1')], [taught, again], prior, NONE)).toEqual([]);
  });

  it('serves no lesson of a paused tool or program group, and serves again once resumed', () => {
    const lessons = [lesson('L1')];
    for (const [kind, name] of [
      ['tool', 'shell'],
      ['program', 'git'],
    ] as const) {
      const paused = pausedGroups([{ kind, name, paused: true, learnFrom: null }]);
      expect(shadowServes(lessons, [outcome('T1', 'error')], [], paused)).toEqual([]);
      const resumed = pausedGroups([{ kind, name, paused: false, learnFrom: new Date(T0) }]);
      expect(ids(shadowServes(lessons, [outcome('T1', 'error')], [], resumed))).toEqual([
        'after_error:L1',
      ]);
    }
  });
});

describe('shadowServes roll-ups', () => {
  const PARENT_KEY = keyAt(CLONE, 'subcommand')!;
  const parent = (id: string, over: Partial<MarkedLesson> = {}, runs = ACTIVE_RUNS) =>
    lesson(id, { shapeKey: PARENT_KEY, rollup: true, excludedKeys: [], ...over }, runs);

  it('serves a roll-up after an error when no child lesson exists', () => {
    expect(ids(shadowServes([parent('P')], [outcome('T1', 'error')], [], NONE))).toEqual([
      'after_error:P',
    ]);
  });

  it('a child at the exact key comes before the roll-up, whatever the record', () => {
    const lessons = [parent('P', { worked: 99 }), lesson('C')];
    const serves = shadowServes(lessons, [outcome('T1', 'error')], [], NONE);
    expect(ids(serves)).toEqual(['after_error:C', 'after_error:P']);
  });

  it('skips a roll-up split back out of the call key, and never serves one before a call', () => {
    const split = parent('P', { excludedKeys: [CLONE_KEY] });
    expect(shadowServes([split], [outcome('T1', 'error')], [], NONE)).toEqual([]);
    const strong = parent('S', {}, STRONG_RUNS);
    expect(ids(shadowServes([strong], [outcome('T2', 'ok')], [], NONE))).toEqual([]);
  });

  it('counts an earlier roll-up row toward the block, so a replay adds nothing', () => {
    const lessons = [parent('P'), lesson('C1'), lesson('C2')];
    const fail = outcome('T1', 'error');
    const first = shadowServes([parent('P'), lesson('C1')], [fail], [], NONE);
    expect(shadowServes(lessons, [fail], first, NONE)).toEqual([]);
  });
});
