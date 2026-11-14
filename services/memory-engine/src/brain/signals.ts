/**
 * Correctness signals: how the user and the checks judged the tasks a lesson was served into. A
 * lesson whose served tasks go bad clearly more often than the user's usual tasks is demoted one
 * state. Knowledge only: a signal can demote a lesson, never grant anything. Pure.
 */
import { z } from 'zod';
import { CONTROL_HELD_CLASS } from './candidates.js';
import type { TaskOutcome } from './candidates.js';
import { applyCorrection, isPaused } from './lifecycle.js';
import type { Lesson, LessonEvidence, PausedGroups } from './lifecycle.js';
import {
  DEFAULT_THRESHOLDS,
  SIGNAL_MIN_SERVED_TASKS,
  SIGNAL_RATE_MARGIN,
  TAKEOVER_AFTER_ACTION_MS,
} from './thresholds.js';
import type { Thresholds } from './thresholds.js';

/** Programs whose result says whether the work is right: `program` or `program subcommand`. */
export const CHECK_PROGRAMS: readonly string[] = [
  ...['pytest', 'cargo test', 'npm test'],
  ...['make', 'tsc', 'eslint'],
];

/** What a signal says about its task. */
export type SignalKind =
  | 'denied'
  | 'takeover'
  | 'task_failed'
  | 'feedback_down'
  | 'feedback_up'
  | 'check_failed'
  | 'check_passed';

/** One judgement of one task, with the event it came from. */
export interface Signal {
  readonly kind: SignalKind;
  readonly taskId: string;
  readonly eventId: string;
  readonly occurredAt: Date;
}

/** One event_log row of a signal type, as signals-read selects it. */
export interface SignalRow {
  readonly id: string;
  readonly type: string;
  readonly task_id: string | null;
  readonly agent_id: string | null;
  readonly occurred_at: Date;
  readonly payload: unknown;
}

/** One tool call of a task, from its tool.outcome event. */
export type Action = Pick<
  TaskOutcome,
  'eventId' | 'taskId' | 'callShape' | 'status' | 'occurredAt'
> & {
  readonly agentId: string;
  /** The outcome's error class; a control-held run (CONTROL_HELD_CLASS) is no check result. */
  readonly errorClass?: string;
};

/** One brain.served row of mode on that reached the agent. */
export interface ServedOn {
  readonly taskId: string;
  readonly lessonId: string;
  readonly servedAt: Date;
  readonly followed: boolean | null;
}

/** What applySignals judges the lessons by. */
export interface SignalInput {
  readonly signals: readonly Signal[];
  /** Every task of the user in the window, for the usual rate. */
  readonly tasks: ReadonlySet<string>;
  readonly served: readonly ServedOn[];
  /** Lookback floor of the job cursor: only a bad signal newer than it can demote. */
  readonly floor: string | null;
}

const decidedSchema = z.object({ approved: z.boolean() });
const failedSchema = z.object({ taskId: z.string().min(1) });
const feedbackSchema = z.object({ taskId: z.string().min(1), verdict: z.enum(['up', 'down']) });
const controlSchema = z.object({ agent_id: z.string().min(1), from: z.string(), to: z.string() });

/** Kinds that make a task bad wherever they occur; task.failed only counts after a followed serve. */
const CORRECTIONS: ReadonlySet<SignalKind> = new Set([
  'denied',
  'takeover',
  'feedback_down',
  'check_failed',
]);

/** Task of the agent's last action at most TAKEOVER_AFTER_ACTION_MS before the takeover. */
function takenFrom(agentId: string, at: Date, actions: readonly Action[]): string | undefined {
  let last: Action | undefined;
  for (const a of actions) {
    if (a.agentId !== agentId || a.occurredAt > at) continue;
    if (last === undefined || a.occurredAt > last.occurredAt) last = a;
  }
  if (last === undefined) return undefined;
  return at.getTime() - last.occurredAt.getTime() <= TAKEOVER_AFTER_ACTION_MS
    ? last.taskId
    : undefined;
}

function taskAndKind(row: SignalRow, actions: readonly Action[]): [string?, SignalKind?] {
  if (row.type === 'approval.decided') {
    const p = decidedSchema.safeParse(row.payload);
    return p.success && !p.data.approved ? [row.task_id ?? undefined, 'denied'] : [];
  }
  if (row.type === 'task.failed') {
    const p = failedSchema.safeParse(row.payload);
    return p.success ? [p.data.taskId, 'task_failed'] : [];
  }
  if (row.type === 'task.feedback') {
    const p = feedbackSchema.safeParse(row.payload);
    return p.success
      ? [p.data.taskId, p.data.verdict === 'up' ? 'feedback_up' : 'feedback_down']
      : [];
  }
  const p = controlSchema.safeParse(row.payload);
  if (!p.success || p.data.to !== 'user' || p.data.from === 'user') return [];
  return [takenFrom(p.data.agent_id, row.occurred_at, actions), 'takeover'];
}

/**
 * The signal of one event: a denied approval, a task failure, a feedback verdict, or a takeover of
 * the computer right after an action (pinned on that action's task).
 * @param row - an approval.decided, task.failed, task.feedback or computer.control_changed row.
 * @param actions - the user's tool calls, to find the task a takeover interrupted.
 * @returns the signal, or undefined when the event says nothing about a task.
 */
export function toSignal(row: SignalRow, actions: readonly Action[]): Signal | undefined {
  const [taskId, kind] = taskAndKind(row, actions);
  if (taskId === undefined || kind === undefined) return undefined;
  return { kind, taskId, eventId: row.id, occurredAt: row.occurred_at };
}

function isCheck(a: Action): boolean {
  const { program, subcommand } = a.callShape;
  if (program === undefined) return false;
  return (
    CHECK_PROGRAMS.includes(program) || CHECK_PROGRAMS.includes(`${program} ${subcommand ?? ''}`)
  );
}

/**
 * The last check-program run of each task, passed or failed (a blocked run, or a run not made
 * because the user held control, says nothing).
 * @param actions - the user's tool calls.
 * @returns one check signal per task that ran a check.
 */
export function checkSignals(actions: readonly Action[]): Signal[] {
  const last = new Map<string, Action>();
  for (const a of actions) {
    if (!isCheck(a) || a.status === 'blocked' || a.errorClass === CONTROL_HELD_CLASS) continue;
    const prev = last.get(a.taskId);
    if (prev === undefined || a.eventId > prev.eventId) last.set(a.taskId, a);
  }
  return [...last.values()].map((a) => ({
    ...{ kind: a.status === 'ok' ? 'check_passed' : 'check_failed', taskId: a.taskId },
    ...{ eventId: a.eventId, occurredAt: a.occurredAt },
  }));
}

/** Where a lesson was served into a task: its first serve, and whether any serve was followed. */
interface Serve {
  readonly servedAt: Date;
  readonly followed: boolean;
}

/** The newest signal that makes the task bad (after the serve, when one is given); none if the user approved it. */
function badSignal(signals: readonly Signal[], serve?: Serve): Signal | undefined {
  if (signals.some((s) => s.kind === 'feedback_up')) return undefined;
  const counts = (s: Signal) =>
    CORRECTIONS.has(s.kind) || (s.kind === 'task_failed' && (serve?.followed ?? true));
  const bad = signals.filter(
    (s) => counts(s) && (serve === undefined || s.occurredAt >= serve.servedAt),
  );
  return bad.reduce<Signal | undefined>(
    (a, s) => (a === undefined || s.eventId > a.eventId ? s : a),
    undefined,
  );
}

function byTask(signals: readonly Signal[]): Map<string, Signal[]> {
  const out = new Map<string, Signal[]>();
  for (const s of signals) out.set(s.taskId, [...(out.get(s.taskId) ?? []), s]);
  return out;
}

/**
 * The user's usual share of bad tasks over the window, once there are enough tasks to count.
 * @param signals - the user's signals.
 * @param tasks - the user's tasks; tasks with a signal count too.
 * @param t - the user's thresholds (default: the starting values).
 * @returns the share of tasks with a bad signal, or undefined below baseRateMinObservations tasks.
 */
export function usualRate(
  signals: readonly Signal[],
  tasks: ReadonlySet<string>,
  t: Thresholds = DEFAULT_THRESHOLDS,
): number | undefined {
  const grouped = byTask(signals);
  const all = new Set([...tasks, ...grouped.keys()]);
  if (all.size < t.baseRateMinObservations) return undefined;
  const bad = [...grouped.values()].filter((s) => badSignal(s) !== undefined).length;
  return bad / all.size;
}

/** The lesson's serves per task since its last correction. */
function servesOf(lesson: Lesson, served: readonly ServedOn[]): Map<string, Serve> {
  const since = lesson.evidence.filter((e) => e.outcome === 'corrected').at(-1)?.occurredAt;
  const out = new Map<string, Serve>();
  for (const r of served) {
    if (r.lessonId !== lesson.id || (since !== undefined && r.servedAt <= since)) continue;
    const prev = out.get(r.taskId);
    const servedAt = prev !== undefined && prev.servedAt < r.servedAt ? prev.servedAt : r.servedAt;
    out.set(r.taskId, { servedAt, followed: (prev?.followed ?? false) || r.followed === true });
  }
  return out;
}

/** The correction a lesson has earned (rule: enough served tasks, bad clearly above usual), if any. */
function correctionOf(
  lesson: Lesson,
  input: SignalInput,
  grouped: Map<string, Signal[]>,
  usual: number,
) {
  const serves = servesOf(lesson, input.served);
  if (serves.size < SIGNAL_MIN_SERVED_TASKS) return undefined;
  const bad = [...serves].flatMap(
    ([taskId, serve]) => badSignal(grouped.get(taskId) ?? [], serve) ?? [],
  );
  if (bad.length / serves.size < usual + SIGNAL_RATE_MARGIN) return undefined;
  const newest = bad.reduce((a, s) => (s.eventId > a.eventId ? s : a));
  if (input.floor !== null && newest.eventId <= input.floor) return undefined;
  const { taskId, eventId, occurredAt } = newest;
  return { taskId, eventId, occurredAt, outcome: 'corrected' } satisfies LessonEvidence;
}

/**
 * Demote, one state, each lesson whose served tasks (mode on) were corrected, denied, failed or
 * failed their checks clearly more often than the user's usual tasks: at least
 * SIGNAL_MIN_SERVED_TASKS served tasks and a bad-task rate of at least the usual rate plus
 * SIGNAL_RATE_MARGIN. task.failed counts against a lesson only after it was followed; a thumbs up
 * clears its task. Only a bad signal newer than the cursor floor demotes, and the correction is
 * recorded as evidence, so a re-run changes nothing. Paused, pinned and tombstoned lessons keep
 * their state.
 * @param lessons - the user's lessons.
 * @param input - signals, tasks, served rows and the cursor floor.
 * @param paused - the user's paused groups.
 * @param t - the user's thresholds (default: the starting values).
 * @returns every lesson; untouched lessons are the same objects.
 */
export function applySignals(
  lessons: readonly Lesson[],
  input: SignalInput,
  paused: PausedGroups,
  t: Thresholds = DEFAULT_THRESHOLDS,
): Lesson[] {
  const usual = usualRate(input.signals, input.tasks, t);
  if (usual === undefined) return [...lessons];
  const grouped = byTask(input.signals);
  return lessons.map((l) => {
    if (isPaused(paused, l)) return l;
    const correction = correctionOf(l, input, grouped, usual);
    return correction === undefined ? l : applyCorrection(l, correction);
  });
}
