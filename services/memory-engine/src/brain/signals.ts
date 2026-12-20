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

export const CHECK_PROGRAMS: readonly string[] = [
  ...['pytest', 'cargo test', 'npm test'],
  ...['make', 'tsc', 'eslint'],
];

export type SignalKind =
  | 'denied'
  | 'takeover'
  | 'task_failed'
  | 'feedback_down'
  | 'feedback_up'
  | 'check_failed'
  | 'check_passed';

export interface Signal {
  readonly kind: SignalKind;
  readonly taskId: string;
  readonly eventId: string;
  readonly occurredAt: Date;
}

export interface SignalRow {
  readonly id: string;
  readonly type: string;
  readonly task_id: string | null;
  readonly agent_id: string | null;
  readonly occurred_at: Date;
  readonly payload: unknown;
}

export type Action = Pick<
  TaskOutcome,
  'eventId' | 'taskId' | 'callShape' | 'status' | 'occurredAt'
> & {
  readonly agentId: string;
  readonly errorClass?: string;
};

export interface ServedOn {
  readonly taskId: string;
  readonly lessonId: string;
  readonly servedAt: Date;
  readonly followed: boolean | null;
}

export interface SignalInput {
  readonly signals: readonly Signal[];
  readonly tasks: ReadonlySet<string>;
  readonly served: readonly ServedOn[];
  readonly floor: string | null;
}

const decidedSchema = z.object({ approved: z.boolean() });
const failedSchema = z.object({ taskId: z.string().min(1) });
const feedbackSchema = z.object({ taskId: z.string().min(1), verdict: z.enum(['up', 'down']) });
const controlSchema = z.object({ agent_id: z.string().min(1), from: z.string(), to: z.string() });

const CORRECTIONS: ReadonlySet<SignalKind> = new Set([
  'denied',
  'takeover',
  'feedback_down',
  'check_failed',
]);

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

interface Serve {
  readonly servedAt: Date;
  readonly followed: boolean;
}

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
