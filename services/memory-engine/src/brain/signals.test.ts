import { describe, expect, it } from 'vitest';
// Fixtures are parsed through the producers' own payload schemas (runtime-contracts); the
// approval.decided payload mirrors the json! of policy-guard src/api/approval.rs, which has no TS schema.
import { controlChangedSchema } from '../../../../packages/runtime-contracts/src/control.js';
import { taskFailedPayloadSchema } from '../../../../packages/runtime-contracts/src/task-events.js';
import { taskFeedbackPayloadSchema } from '../../../../packages/runtime-contracts/src/task-feedback.js';
import { toolOutcomePayloadSchema } from '../../../../packages/runtime-contracts/src/tool-outcome.js';
import { CONTROL_HELD_CLASS } from './candidates.js';
import type { CallShape } from './keys.js';
import type { Lesson } from './lifecycle.js';
import { pausedGroups } from './lifecycle.js';
import { applySignals, checkSignals, toSignal, usualRate } from './signals.js';
import type { Action, ServedOn, Signal, SignalInput, SignalRow } from './signals.js';
import { TAKEOVER_AFTER_ACTION_MS } from './thresholds.js';

const T0 = new Date('2026-11-01T09:00:00Z');
const MINUTE = 60_000;
const at = (minutes: number): Date => new Date(T0.getTime() + minutes * MINUTE);
const ulidOf = (n: number): string => `01JD${String(n).padStart(22, '0')}`;
const AGENT = ulidOf(1);
const THREAD = ulidOf(2);
const LESSON = ulidOf(3);
const task = (n: number): string => ulidOf(1_000 + n);
const NO_PAUSE = pausedGroups([]);

function row(
  n: number,
  type: string,
  payload: unknown,
  minutes: number,
  taskId?: string,
): SignalRow {
  const ids = { id: ulidOf(5_000 + n), task_id: taskId ?? null, agent_id: AGENT };
  return { ...ids, type, payload, occurred_at: at(minutes) };
}

const feedback = (n: number, taskId: string, verdict: 'up' | 'down', minutes: number) =>
  row(
    n,
    'task.feedback',
    taskFeedbackPayloadSchema.parse({ taskId, threadId: THREAD, agentId: AGENT, verdict }),
    minutes,
    taskId,
  );

const failed = (n: number, taskId: string, minutes: number) =>
  row(
    n,
    'task.failed',
    taskFailedPayloadSchema.parse({
      taskId,
      threadId: THREAD,
      agentId: AGENT,
      error: 'boom',
      code: 'unknown',
    }),
    minutes,
    taskId,
  );

function decided(n: number, taskId: string, approved: boolean, minutes: number): SignalRow {
  const payload = {
    ...{ approval_id: ulidOf(7_000 + n), approved, decided_by: ulidOf(8), request_id: ulidOf(9) },
    ...{ action_hash: 'ab'.repeat(32), risk_class: 'write_reversible' },
  };
  return row(n, 'approval.decided', payload, minutes, taskId);
}

function control(n: number, from: string, to: string, minutes: number): SignalRow {
  const full = {
    agent_id: AGENT,
    from,
    to,
    holder: 'user',
    version: n,
    expires_at: 0,
    reason: 'take_over',
  };
  return row(n, 'computer.control_changed', controlChangedSchema.parse(full), minutes);
}

function action(n: number, taskId: string, shape: CallShape, ok: boolean, minutes: number): Action {
  // The brain reads only ok, error and blocked rows; a denied or expired call never ran.
  const status: Action['status'] = ok ? 'ok' : 'error';
  const payload = toolOutcomePayloadSchema.parse({
    ...{ taskId, agentId: AGENT, toolRef: shape.tool, action: 'run', requestId: ulidOf(9_000 + n) },
    ...{
      callShape: shape,
      status,
      errorClass: ok ? 'ok' : 'exit:1',
      taint: [],
    },
  });
  return { ...payload, status, eventId: ulidOf(3_000 + n), occurredAt: at(minutes) };
}

const SHELL: CallShape = { tool: 'shell', program: 'ls', names: ['path'] };
const shell = (program: string, subcommand?: string): CallShape => ({
  ...SHELL,
  program,
  subcommand,
});

const lesson: Lesson = {
  ...{ id: LESSON, tool: 'shell', program: 'git', shapeKey: 'shell|git|clone|url' },
  ...{ errorClass: 'exit:128', kind: 'fix', fix: { added: ['c'], removed: [] } },
  ...{ state: 'active', pinned: false, tasksSeen: 2, worked: 2, failed: 0, failedInRow: 0 },
  ...{ firstSeen: at(-100), lastSeen: at(-50), cleanEvidence: true, evidence: [] },
};

describe('toSignal', () => {
  it('reads denials, failures and both feedback verdicts from their real payloads', () => {
    const signals = [
      decided(1, task(1), false, 5),
      decided(2, task(1), true, 6),
      failed(3, task(2), 7),
      feedback(4, task(3), 'down', 8),
      feedback(5, task(4), 'up', 9),
    ].map((r) => toSignal(r, []));
    expect(signals.map((s) => s && [s.kind, s.taskId])).toEqual([
      ['denied', task(1)],
      undefined,
      ['task_failed', task(2)],
      ['feedback_down', task(3)],
      ['feedback_up', task(4)],
    ]);
  });

  it('pins a takeover on the task of the action right before it, never a late one or a hand-back', () => {
    const actions = [action(1, task(1), SHELL, true, 0), action(2, task(2), SHELL, true, 1)];
    const late = 1 + TAKEOVER_AFTER_ACTION_MS / MINUTE + 1;
    expect(toSignal(control(1, 'agent', 'user', 2), actions)).toMatchObject({
      kind: 'takeover',
      taskId: task(2),
    });
    expect(toSignal(control(2, 'agent', 'user', late), actions)).toBeUndefined();
    expect(toSignal(control(3, 'user', 'agent', 2), actions)).toBeUndefined();
  });

  it('skips a payload that does not parse', () => {
    expect(toSignal(row(1, 'task.feedback', { verdict: 'down' }, 0), [])).toBeUndefined();
  });
});

describe('checkSignals', () => {
  it('takes the last check run of each task, for check programs only', () => {
    const actions = [
      action(1, task(1), shell('pytest'), false, 0),
      action(2, task(1), shell('pytest'), true, 1),
      action(3, task(2), shell('cargo', 'build'), false, 2),
      action(4, task(2), shell('cargo', 'test'), false, 3),
      action(5, task(3), shell('npm', 'test'), true, 4),
      action(6, task(3), shell('ls'), false, 5),
    ];
    const byTask = checkSignals(actions).map((s) => [s.taskId, s.kind, s.eventId]);
    expect(byTask.sort()).toEqual([
      [task(1), 'check_passed', ulidOf(3_002)],
      [task(2), 'check_failed', ulidOf(3_004)],
      [task(3), 'check_passed', ulidOf(3_005)],
    ]);
  });

  it('skips a run not made because the user held control, whatever its status', () => {
    const held = (n: number, taskId: string, status: Action['status'], minutes: number) => ({
      ...action(n, taskId, shell('pytest'), false, minutes),
      status,
      errorClass: CONTROL_HELD_CLASS,
    });
    const actions = [
      held(1, task(1), 'error', 0),
      held(2, task(1), 'blocked', 1),
      action(3, task(2), shell('make'), false, 2),
      action(4, task(3), shell('tsc'), true, 3),
      held(5, task(3), 'error', 4),
    ];
    const byTask = checkSignals(actions).map((s) => [s.taskId, s.kind, s.eventId]);
    expect(byTask.sort()).toEqual([
      [task(2), 'check_failed', ulidOf(3_003)],
      [task(3), 'check_passed', ulidOf(3_004)],
    ]);
    const takeover = toSignal(control(1, 'agent', 'user', 5), actions);
    expect(takeover).toMatchObject({ kind: 'takeover', taskId: task(3) });
  });

  it('pins the takeover marker to its runtime-contracts value', () => {
    expect(CONTROL_HELD_CLASS).toBe('not_run:control_held');
  });
});

const bad = (n: number, taskId: string, minutes = 10): Signal => ({
  ...{ kind: 'feedback_down', taskId, eventId: ulidOf(6_000 + n) },
  occurredAt: at(minutes),
});

describe('usualRate', () => {
  it('counts only from three tasks on, as the share of tasks with a bad signal', () => {
    expect(usualRate([bad(1, task(1))], new Set([task(1), task(2)]))).toBeUndefined();
    const tasks = new Set([task(1), task(2), task(3), task(4)]);
    expect(usualRate([bad(1, task(1)), bad(2, task(1))], tasks)).toBe(0.25);
  });
});

describe('applySignals', () => {
  const SERVED_TASKS = 5;
  const servedTasks = Array.from({ length: SERVED_TASKS }, (_, i) => task(100 + i));
  const otherTasks = Array.from({ length: 10 }, (_, i) => task(200 + i));
  const served = (followed: boolean | null = null): ServedOn[] =>
    servedTasks.map((taskId) => ({ taskId, lessonId: LESSON, servedAt: at(0), followed }));
  const input = (signals: Signal[], rows = served(), floor: string | null = null): SignalInput => ({
    ...{ signals, served: rows, floor },
    tasks: new Set([...servedTasks, ...otherTasks]),
  });
  const downOn = (count: number) => servedTasks.slice(0, count).map((t, i) => bad(i, t));
  const run = (i: SignalInput, l = lesson) => applySignals([l], i, NO_PAUSE)[0]!;

  it('demotes a lesson whose served tasks go bad clearly more often than usual, once', () => {
    const demoted = run(input(downOn(3)));
    expect(demoted.state).toBe('candidate');
    expect(demoted.evidence).toEqual([
      { taskId: servedTasks[2], eventId: ulidOf(6_002), outcome: 'corrected', occurredAt: at(10) },
    ]);
    expect(run(input(downOn(3)), demoted)).toBe(demoted);
  });

  it('leaves a lesson below the rule: too few served tasks, or not clearly above usual', () => {
    expect(run(input(downOn(3), served().slice(1)))).toBe(lesson);
    const usualBad = otherTasks.slice(0, 4).map((t, i) => bad(50 + i, t));
    expect(run(input([...downOn(3), ...usualBad]))).toBe(lesson);
  });

  it('counts task.failed only after a followed serve, and an up verdict clears the task', () => {
    const fails = servedTasks
      .slice(0, 3)
      .map((t, i): Signal => ({ ...bad(i, t), kind: 'task_failed' }));
    expect(run(input(fails))).toBe(lesson);
    expect(run(input(fails, served(true))).state).toBe('candidate');
    const ups = servedTasks
      .slice(0, 2)
      .map((t, i): Signal => ({ ...bad(20 + i, t), kind: 'feedback_up' }));
    expect(run(input([...downOn(3), ...ups]))).toBe(lesson);
  });

  it('ignores signals from before the serve, and with nothing newer than the cursor floor', () => {
    const early = servedTasks.slice(0, 3).map((t, i) => bad(i, t, -1));
    expect(run(input(early))).toBe(lesson);
    expect(run(input(downOn(3), served(), ulidOf(6_009)))).toBe(lesson);
  });

  it('never demotes a pinned or paused lesson', () => {
    expect(run(input(downOn(3)), { ...lesson, pinned: true }).state).toBe('active');
    const paused = pausedGroups([{ kind: 'program', name: 'git', paused: true, learnFrom: null }]);
    expect(applySignals([lesson], input(downOn(3)), paused)[0]).toBe(lesson);
  });
});
