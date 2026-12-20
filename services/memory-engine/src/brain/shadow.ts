import type { TaskOutcome } from './candidates.js';
import { keyAt, parents } from './keys.js';
import { applyEvidence, decay, isPaused } from './lifecycle.js';
import type { Lesson, LessonState, PausedGroups } from './lifecycle.js';
import { excludes } from './rollup.js';
import type { MarkedLesson } from './rollup.js';
import { DEFAULT_THRESHOLDS } from './thresholds.js';
import type { Thresholds } from './thresholds.js';

export const MAX_LESSONS_PER_BLOCK = 2;

export interface ShadowOutcome extends TaskOutcome {
  readonly agentId: string;
}

export type ServeStage = 'after_error' | 'before_call';

export interface ShadowServe {
  readonly lessonId: string;
  readonly agentId: string;
  readonly taskId: string;
  readonly stage: ServeStage;
  readonly servedAt: Date;
}

export type PriorServe = Omit<ShadowServe, 'agentId'>;

interface TaskState {
  readonly served: Set<string>;
  readonly advisedKinds: Set<string>;
  readonly blocks: Map<string, number>;
}

interface Entry {
  readonly lesson: MarkedLesson;
  readonly at: readonly number[];
  readonly states: readonly Lesson[];
}

function blockKey(stage: ServeStage, shapeKey: string, at: Date): string {
  return `${stage}|${shapeKey}|${String(at.getTime())}`;
}

function entryOf(lesson: MarkedLesson, t: Thresholds = DEFAULT_THRESHOLDS): Entry {
  const rows = [...lesson.evidence].sort(
    (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.eventId.localeCompare(b.eventId),
  );
  const start = rows[0]?.occurredAt ?? lesson.firstSeen;
  let now: Lesson = {
    ...{ ...lesson, state: 'candidate', deletedAt: undefined, lastUsed: undefined, evidence: [] },
    ...{ tasksSeen: 0, worked: 0, failed: 0, failedInRow: 0, firstSeen: start, lastSeen: start },
  };
  const states = rows.map((e) => (now = applyEvidence(now, { ...e, clean: false }, t)));
  return { lesson, at: rows.map((e) => e.occurredAt.getTime()), states };
}

function stateAt(entry: Entry, call: Date, t: Thresholds = DEFAULT_THRESHOLDS): LessonState {
  const earlier = entry.at.filter((ms) => ms < call.getTime()).length;
  const then = entry.states[earlier - 1];
  return then === undefined ? 'candidate' : decay(then, call, t).state;
}

function byShapeKey(
  lessons: readonly MarkedLesson[],
  paused: PausedGroups,
  t: Thresholds,
): Map<string, Entry[]> {
  const out = new Map<string, Entry[]>();
  for (const l of lessons) {
    if (l.deletedAt !== undefined || isPaused(paused, l)) continue;
    out.set(l.shapeKey, [...(out.get(l.shapeKey) ?? []), entryOf(l, t)]);
  }
  return out;
}

export function rank(a: Lesson, b: Lesson): number {
  const record = b.worked - b.failed - (a.worked - a.failed);
  if (record !== 0) return record;
  const recency = b.lastSeen.getTime() - a.lastSeen.getTime();
  return recency !== 0 ? recency : a.id.localeCompare(b.id);
}

function servable(l: Lesson, o: ShadowOutcome, state: TaskState): boolean {
  if (state.served.has(l.id)) return false;
  if (l.evidence.some((e) => e.taskId === o.taskId)) return false;
  return l.pinned || l.cleanEvidence || o.taint.length > 0;
}

function block(
  matches: readonly Lesson[],
  o: ShadowOutcome,
  { stage, keys }: { stage: ServeStage; keys: readonly string[] },
  state: TaskState,
): ShadowServe[] {
  const at = (key: string) => blockKey(stage, key, o.occurredAt);
  const held = keys.reduce((n, k) => n + (state.blocks.get(at(k)) ?? 0), 0);
  const level = (l: Lesson): number => keys.indexOf(l.shapeKey);
  const picked = matches
    .filter((l) => servable(l, o, state))
    .sort((a, b) => level(a) - level(b) || rank(a, b))
    .slice(0, Math.max(MAX_LESSONS_PER_BLOCK - held, 0));
  for (const l of picked) {
    state.served.add(l.id);
    state.blocks.set(at(l.shapeKey), (state.blocks.get(at(l.shapeKey)) ?? 0) + 1);
  }
  const { taskId, agentId, occurredAt: servedAt } = o;
  return picked.map((l) => ({ lessonId: l.id, agentId, taskId, stage, servedAt }));
}

function beforeCall(
  matches: readonly { l: MarkedLesson; s: LessonState }[],
  o: ShadowOutcome,
  key: string,
  state: TaskState,
): ShadowServe[] {
  const strong = matches
    .filter((m) => m.s === 'strong' && m.l.shapeKey === key && m.l.rollup !== true)
    .map((m) => m.l);
  const before = block(strong, o, { stage: 'before_call', keys: [key] }, state);
  if (before.length > 0) state.advisedKinds.add(key);
  return before;
}

function replayCall(
  o: ShadowOutcome,
  index: Map<string, Entry[]>,
  state: TaskState,
  t: Thresholds,
) {
  const key = keyAt(o.callShape, 'shape')!;
  const keys = [key, ...parents(key)];
  const at = (e: Entry) => stateAt(e, o.occurredAt, t);
  const matches = keys
    .flatMap((k) => index.get(k) ?? [])
    .filter((e) => !excludes(e.lesson, key))
    .map((e) => ({ l: e.lesson, s: at(e) }));
  const out = state.advisedKinds.has(key) ? [] : beforeCall(matches, o, key, state);
  if (o.status === 'ok') return out;
  const after = matches
    .filter((m) => (m.s === 'active' || m.s === 'strong') && m.l.errorClass === o.errorClass)
    .map((m) => m.l);
  return [...out, ...block(after, o, { stage: 'after_error', keys }, state)];
}

function seeded(prior: readonly PriorServe[], byId: ReadonlyMap<string, Lesson>): TaskState {
  const state: TaskState = { served: new Set(), advisedKinds: new Set(), blocks: new Map() };
  for (const p of prior) {
    state.served.add(p.lessonId);
    const shapeKey = byId.get(p.lessonId)?.shapeKey;
    if (shapeKey === undefined) continue;
    if (p.stage === 'before_call') state.advisedKinds.add(shapeKey);
    const key = blockKey(p.stage, shapeKey, p.servedAt);
    state.blocks.set(key, (state.blocks.get(key) ?? 0) + 1);
  }
  return state;
}

function byTask(prior: readonly PriorServe[]): Map<string, PriorServe[]> {
  const out = new Map<string, PriorServe[]>();
  for (const p of prior) out.set(p.taskId, [...(out.get(p.taskId) ?? []), p]);
  return out;
}

export function shadowServes(
  lessons: readonly MarkedLesson[],
  outcomes: readonly ShadowOutcome[],
  prior: readonly PriorServe[],
  paused: PausedGroups,
  t: Thresholds = DEFAULT_THRESHOLDS,
): ShadowServe[] {
  const index = byShapeKey(lessons, paused, t);
  const byId = new Map(lessons.map((l) => [l.id, l]));
  const priorByTask = byTask(prior);
  const states = new Map<string, TaskState>();
  const ordered = [...outcomes].sort(
    (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.eventId.localeCompare(b.eventId),
  );
  const out: ShadowServe[] = [];
  for (const o of ordered) {
    const state = states.get(o.taskId) ?? seeded(priorByTask.get(o.taskId) ?? [], byId);
    states.set(o.taskId, state);
    out.push(...replayCall(o, index, state, t));
  }
  return out;
}
