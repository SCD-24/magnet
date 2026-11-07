/** Shadow replay (brain spec section 7): what would have been served, never served. Pure; no I/O. */
import type { TaskOutcome } from './candidates.js';
import { keyAt } from './keys.js';
import { applyEvidence, decay, isPaused } from './lifecycle.js';
import type { Lesson, LessonState, PausedGroups } from './lifecycle.js';

/** At most this many lessons in one block (one error or one call). */
export const MAX_LESSONS_PER_BLOCK = 2;

/** A tool outcome with the agent that made the call. */
export interface ShadowOutcome extends TaskOutcome {
  readonly agentId: string;
}

/** Where a lesson would have been served: after the failing result, or in place of the call. */
export type ServeStage = 'after_error' | 'before_call';

/** One brain.served row (mode shadow) without its id and user. */
export interface ShadowServe {
  readonly lessonId: string;
  readonly agentId: string;
  readonly taskId: string;
  readonly stage: ServeStage;
  readonly servedAt: Date;
}

/** A brain.served row an earlier run wrote: enough to know its task, lesson and block. */
export type PriorServe = Omit<ShadowServe, 'agentId'>;

/** Per-task replay state: lessons served, call kinds advised before a call, lessons per block. */
interface TaskState {
  readonly served: Set<string>;
  readonly advisedKinds: Set<string>;
  readonly blocks: Map<string, number>;
}

/** A lesson with its states over time: states[i] is the lesson after its evidence up to at[i]. */
interface Entry {
  readonly lesson: Lesson;
  readonly at: readonly number[];
  readonly states: readonly Lesson[];
}

/**
 * A block is one stage of one call. served_at is the call's time and a lesson's shape key is the
 * call's kind, so a stored row names its block without the call's event id.
 */
function blockKey(stage: ServeStage, shapeKey: string, at: Date): string {
  return `${stage}|${shapeKey}|${String(at.getTime())}`;
}

/** Replay the lesson's evidence, oldest first, through the lifecycle from an empty lesson. */
function entryOf(lesson: Lesson): Entry {
  const rows = [...lesson.evidence].sort(
    (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.eventId.localeCompare(b.eventId),
  );
  const start = rows[0]?.occurredAt ?? lesson.firstSeen;
  let now: Lesson = {
    ...{ ...lesson, state: 'candidate', deletedAt: undefined, lastUsed: undefined, evidence: [] },
    ...{ tasksSeen: 0, worked: 0, failed: 0, failedInRow: 0, firstSeen: start, lastSeen: start },
  };
  const states = rows.map((e) => (now = applyEvidence(now, { ...e, clean: false })));
  return { lesson, at: rows.map((e) => e.occurredAt.getTime()), states };
}

/** The lesson's state at a call: from its evidence dated strictly before it, decayed to then. */
function stateAt(entry: Entry, call: Date): LessonState {
  const earlier = entry.at.filter((ms) => ms < call.getTime()).length;
  const then = entry.states[earlier - 1];
  return then === undefined ? 'candidate' : decay(then, call).state;
}

/** Servable lessons by shape key: never a deleted one, nor one whose tool or program is paused. */
function byShapeKey(lessons: readonly Lesson[], paused: PausedGroups): Map<string, Entry[]> {
  const out = new Map<string, Entry[]>();
  for (const l of lessons) {
    if (l.deletedAt !== undefined || isPaused(paused, l)) continue;
    out.set(l.shapeKey, [...(out.get(l.shapeKey) ?? []), entryOf(l)]);
  }
  return out;
}

/** Rank by record (worked minus failed), then recency, then id so replays are deterministic. */
export function rank(a: Lesson, b: Lesson): number {
  const record = b.worked - b.failed - (a.worked - a.failed);
  if (record !== 0) return record;
  const recency = b.lastSeen.getTime() - a.lastSeen.getTime();
  return recency !== 0 ? recency : a.id.localeCompare(b.id);
}

/** Trust rule (section 8): tainted-only lessons go into tainted tasks only; pinned ones anywhere. */
function servable(l: Lesson, o: ShadowOutcome, state: TaskState): boolean {
  if (state.served.has(l.id)) return false;
  if (l.evidence.some((e) => e.taskId === o.taskId)) return false;
  return l.pinned || l.cleanEvidence || o.taint.length > 0;
}

function block(
  matches: readonly Lesson[],
  o: ShadowOutcome,
  stage: ServeStage,
  state: TaskState,
): ShadowServe[] {
  const key = blockKey(stage, keyAt(o.callShape, 'shape')!, o.occurredAt);
  const held = state.blocks.get(key) ?? 0;
  const picked = matches
    .filter((l) => servable(l, o, state))
    .sort(rank)
    .slice(0, Math.max(MAX_LESSONS_PER_BLOCK - held, 0));
  for (const l of picked) state.served.add(l.id);
  state.blocks.set(key, held + picked.length);
  const { taskId, agentId, occurredAt: servedAt } = o;
  return picked.map((l) => ({ lessonId: l.id, agentId, taskId, stage, servedAt }));
}

function replayCall(o: ShadowOutcome, index: Map<string, Entry[]>, state: TaskState) {
  const key = keyAt(o.callShape, 'shape')!;
  const matches = (index.get(key) ?? []).map((e) => ({ l: e.lesson, s: stateAt(e, o.occurredAt) }));
  const out: ShadowServe[] = [];
  if (!state.advisedKinds.has(key)) {
    const strong = matches.filter((m) => m.s === 'strong').map((m) => m.l);
    const before = block(strong, o, 'before_call', state);
    if (before.length > 0) state.advisedKinds.add(key);
    out.push(...before);
  }
  if (o.status === 'ok') return out;
  const after = matches
    .filter((m) => (m.s === 'active' || m.s === 'strong') && m.l.errorClass === o.errorClass)
    .map((m) => m.l);
  return [...out, ...block(after, o, 'after_error', state)];
}

/** A task's state from the rows earlier runs wrote for it. */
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

/**
 * Replay outcomes against the lessons and list what would have been served in shadow mode. Each
 * lesson is judged as it stood at the call: its state from only the evidence dated before the
 * call. Each call first gets the strong lessons for its exact key (once per call kind per task);
 * a failed call then gets the active or strong lessons for its key and error class. A block holds
 * the two best by record; a lesson is never served twice in a task, nor in a task it was learned
 * from. A lesson whose tool group or program group is paused is never served. Rows from earlier
 * runs count toward all three limits, so a replay over the same calls adds nothing.
 * @param lessons - the user's lessons after this run's learning, tombstones included.
 * @param outcomes - outcomes of shadow-mode agents to replay, any order.
 * @param prior - brain.served rows earlier runs wrote for these outcomes' tasks.
 * @param paused - the user's paused groups; their lessons are left out.
 * @returns the serves, in time order of the calls they follow.
 */
export function shadowServes(
  lessons: readonly Lesson[],
  outcomes: readonly ShadowOutcome[],
  prior: readonly PriorServe[],
  paused: PausedGroups,
): ShadowServe[] {
  const index = byShapeKey(lessons, paused);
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
    out.push(...replayCall(o, index, state));
  }
  return out;
}
