/** Candidate lessons from recorded tool outcomes, per the brain spec sections 4-5. Pure; no I/O. */
import type { BaseRate, OutcomeRecord } from './base-rates.js';
import { keyAt, parents } from './keys.js';
import type { CallShape } from './keys.js';
import { screen } from './screen.js';
import { isSurprise } from './surprise.js';
import { CHEAPER_MIN_RUNS, DEFAULT_THRESHOLDS } from './thresholds.js';
import type { Thresholds } from './thresholds.js';

/**
 * errorClass prefix of a tool.outcome whose call never ran (Guard unreachable, approval denied or
 * expired, runtime refusal); mirrors NOT_RUN_CLASS_PREFIX of the runtime-contracts payload. Such a
 * row says nothing about how the tool behaves, so the brain neither learns from nor counts it.
 */
export const NOT_RUN_CLASS_PREFIX = 'not_run:';

/**
 * errorClass of a tool.outcome not run because the user held control of the agent's desktop
 * (status 'blocked' from Policy Guard, or 'error' from agent-worker); twin of CONTROL_HELD_CLASS in
 * packages/runtime-contracts/src/control.ts. Not a failure: the brain never learns from it.
 */
export const CONTROL_HELD_CLASS = `${NOT_RUN_CLASS_PREFIX}control_held`;

/** One tool.outcome event as the brain reads it: the outcome plus its ids, error class and taint. */
export interface TaskOutcome extends OutcomeRecord {
  readonly eventId: string;
  readonly taskId: string;
  readonly errorClass: string;
  readonly taint: readonly string[];
}

/** What a lesson can say; the brain.lesson kind CHECK values. */
export type LessonKind = 'fix' | 'order' | 'substitute' | 'dead_end' | 'cheaper';

/**
 * The remedy of a lesson, names only (brain.lesson.fix). fix: names added and removed, and the new
 * subcommand when it changed; order: the call run first; substitute: the program that worked
 * instead; cheaper: the names of the cheaper variant. Empty for a dead end.
 */
export interface LessonFix {
  readonly added?: readonly string[];
  readonly removed?: readonly string[];
  readonly subcommand?: string;
  readonly first?: CallShape;
  readonly substitute?: CallShape;
  readonly variant?: readonly string[];
}

/** What makes two lessons the same lesson: the brain.lesson_identity columns without the user. */
export interface LessonIdentity {
  readonly shapeKey: string;
  readonly errorClass: string | null;
  readonly kind: LessonKind;
  readonly fix: LessonFix;
}

/** The one observation a candidate rests on; clean when none of its outcomes carried taint. */
export interface CandidateEvidence {
  readonly taskId: string;
  readonly eventId: string;
  readonly occurredAt: Date;
  readonly clean: boolean;
}

/** A lesson candidate produced by one surprise (or one cheap run) in one task. */
export interface Candidate extends LessonIdentity {
  readonly tool: string;
  readonly program?: string | undefined;
  readonly subcommand?: string | undefined;
  readonly evidence: CandidateEvidence;
}

type Variants = ReadonlyMap<string, string>;

function shapeKeyOf(shape: CallShape): string {
  return keyAt(shape, 'shape')!;
}

function namesOnly(shape: CallShape): CallShape {
  const names = [...shape.names].sort();
  const program = shape.program === undefined ? {} : { program: shape.program };
  const subcommand = shape.subcommand === undefined ? {} : { subcommand: shape.subcommand };
  return { tool: shape.tool, ...program, ...subcommand, names };
}

function evidenceAt(at: TaskOutcome, restsOn: readonly TaskOutcome[]): CandidateEvidence {
  const clean = restsOn.every((o) => o.taint.length === 0);
  return { taskId: at.taskId, eventId: at.eventId, occurredAt: at.occurredAt, clean };
}

function build(identity: LessonIdentity, shape: CallShape, evidence: CandidateEvidence): Candidate {
  const { tool, program, subcommand } = shape;
  return { ...identity, tool, program, subcommand, evidence };
}

function failureCandidate(
  failure: TaskOutcome,
  kind: LessonKind,
  fix: LessonFix,
  evidence: CandidateEvidence,
): Candidate {
  const shapeKey = shapeKeyOf(failure.callShape);
  return build(
    { shapeKey, errorClass: failure.errorClass, kind, fix },
    failure.callShape,
    evidence,
  );
}

function sameProgram(a: TaskOutcome, b: TaskOutcome): boolean {
  return a.callShape.tool === b.callShape.tool && a.callShape.program === b.callShape.program;
}

function isSwap(o: TaskOutcome, failure: TaskOutcome): boolean {
  const both = failure.callShape.program !== undefined && o.callShape.program !== undefined;
  return both && o.callShape.tool === failure.callShape.tool && !sameProgram(o, failure);
}

function names(from: CallShape, to: CallShape): { added: string[]; removed: string[] } {
  const before = new Set(from.names);
  const after = new Set(to.names);
  const added = [...after].filter((n) => !before.has(n)).sort();
  const removed = [...before].filter((n) => !after.has(n)).sort();
  return { added, removed };
}

function fixCandidate(failure: TaskOutcome, fixed: TaskOutcome): Candidate {
  const to = fixed.callShape;
  const changed = (failure.callShape.subcommand ?? '') !== (to.subcommand ?? '');
  const subcommand = changed ? { subcommand: to.subcommand ?? '' } : {};
  const fix = { ...names(failure.callShape, to), ...subcommand };
  return failureCandidate(failure, 'fix', fix, evidenceAt(fixed, [failure, fixed]));
}

function orderCandidate(
  failure: TaskOutcome,
  later: readonly TaskOutcome[],
  retry: number,
): Candidate | undefined {
  const first = later
    .slice(0, retry)
    .filter((o) => o.status === 'ok')
    .at(-1);
  if (first === undefined) return undefined;
  const worked = later[retry]!;
  const fix = { first: namesOnly(first.callShape) };
  return failureCandidate(failure, 'order', fix, evidenceAt(worked, [failure, first, worked]));
}

function substituteCandidate(failure: TaskOutcome, swapped: TaskOutcome): Candidate {
  const fix = { substitute: namesOnly(swapped.callShape) };
  return failureCandidate(failure, 'substitute', fix, evidenceAt(swapped, [failure, swapped]));
}

/**
 * A surprising failure's candidate. The same shape working later after another call is an order;
 * the same program with another shape is a fix; another program is a substitute; nothing is a dead
 * end. A plain retry, and any recovery after a Guard block, teaches nothing.
 */
function recoveryCandidate(run: readonly TaskOutcome[], index: number): Candidate | undefined {
  const failure = run[index]!;
  const later = run.slice(index + 1).filter((o) => o.status === 'ok');
  const key = shapeKeyOf(failure.callShape);
  const retry = later.findIndex((o) => shapeKeyOf(o.callShape) === key);
  const fixed = later.find((o) => sameProgram(o, failure));
  const swapped = later.find((o) => isSwap(o, failure));
  if (retry < 0 && fixed === undefined && swapped === undefined) {
    return failureCandidate(failure, 'dead_end', {}, evidenceAt(failure, [failure]));
  }
  if (failure.status === 'blocked') return undefined;
  if (retry >= 0) return orderCandidate(failure, later, retry);
  return fixed !== undefined
    ? fixCandidate(failure, fixed)
    : substituteCandidate(failure, swapped!);
}

function isCheaper(
  variant: BaseRate,
  usual: BaseRate,
  t: Thresholds = DEFAULT_THRESHOLDS,
): boolean {
  const enough = Math.min(variant.observations, usual.observations) >= CHEAPER_MIN_RUNS;
  const far = (v: number | undefined, u: number | undefined): boolean =>
    v !== undefined && u !== undefined && u > 0 && v * t.cheaperFactor <= u;
  const cost = far(variant.durationMsP50, usual.durationMsP50);
  return enough && (cost || far(variant.resultBytesP50, usual.resultBytesP50));
}

function addCheaper(siblings: readonly BaseRate[], out: Map<string, string>, t: Thresholds): void {
  const usual = siblings.reduce((a, b) => (b.observations > a.observations ? b : a));
  for (const rate of siblings) {
    if (rate !== usual && isCheaper(rate, usual, t)) out.set(rate.key, usual.key);
  }
}

/** Shape keys of variants far cheaper than their most-run sibling, mapped to that sibling's key. */
function cheaperVariants(history: ReadonlyMap<string, BaseRate>, t: Thresholds): Variants {
  const groups = new Map<string, BaseRate[]>();
  for (const rate of history.values()) {
    if (rate.keyLevel !== 'shape') continue;
    const parent = parents(rate.key)[0] ?? '';
    groups.set(parent, [...(groups.get(parent) ?? []), rate]);
  }
  const out = new Map<string, string>();
  for (const siblings of groups.values()) addCheaper(siblings, out, t);
  return out;
}

function cheaperCandidate(o: TaskOutcome, variants: Variants): Candidate | undefined {
  const usualKey = variants.get(shapeKeyOf(o.callShape));
  if (usualKey === undefined) return undefined;
  const fix = { variant: [...o.callShape.names].sort() };
  const identity = { shapeKey: usualKey, errorClass: null, kind: 'cheaper' as const, fix };
  return build(identity, o.callShape, evidenceAt(o, [o]));
}

function fixNames(fix: LessonFix): string[] {
  const { added = [], first, substitute, variant = [] } = fix;
  return [...added, ...(first?.names ?? []), ...(substitute?.names ?? []), ...variant];
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== 'object' || value === null) return value;
  const entries = Object.entries(value).filter(([, v]) => v !== undefined);
  entries.sort(([a], [b]) => (a < b ? -1 : 1));
  return Object.fromEntries(entries.map(([k, v]) => [k, canonical(v)]));
}

/**
 * The identity of a lesson: same key and same fix means the same lesson (brain.lesson_identity).
 * Values never enter it, so two runs that differ only in values share one identity.
 * @param lesson - a candidate or lesson.
 * @returns a string equal for, and only for, the same lesson; key order of the fix is ignored.
 */
export function identityOf(lesson: LessonIdentity): string {
  const { shapeKey, errorClass, kind, fix } = lesson;
  return JSON.stringify([shapeKey, errorClass, kind, canonical(fix)]);
}

function byTask(outcomes: readonly TaskOutcome[]): TaskOutcome[][] {
  const tasks = new Map<string, TaskOutcome[]>();
  for (const o of outcomes) tasks.set(o.taskId, [...(tasks.get(o.taskId) ?? []), o]);
  const byTime = (a: TaskOutcome, b: TaskOutcome): number =>
    a.occurredAt.getTime() - b.occurredAt.getTime();
  return [...tasks.values()].map((run) => [...run].sort(byTime));
}

function fromRun(
  run: readonly TaskOutcome[],
  history: ReadonlyMap<string, BaseRate>,
  variants: Variants,
  t: Thresholds,
): Candidate[] {
  const found = run.map((o, i) => {
    if (o.status === 'ok') return cheaperCandidate(o, variants);
    return isSurprise(o, history, t) ? recoveryCandidate(run, i) : undefined;
  });
  const unique = new Map<string, Candidate>();
  for (const c of found) {
    if (c === undefined || !screen({ names: fixNames(c.fix) }).ok) continue;
    if (!unique.has(identityOf(c))) unique.set(identityOf(c), c);
  }
  return [...unique.values()];
}

/**
 * Candidate lessons in recorded outcomes. Within each task (ordered by time), a surprising failure
 * yields a fix, order, substitute or dead end, and a successful run of a variant far cheaper than
 * its usual sibling yields a cheaper candidate. Candidates failing the safety screen are dropped,
 * and each task yields one candidate per lesson identity.
 * @param outcomes - tool outcomes of one user, any tasks, any order.
 * @param history - base rates from before these outcomes, from baseRates().
 * @param t - the user's thresholds (default: the starting values).
 * @returns the candidates, in task then time order.
 */
export function extractCandidates(
  outcomes: readonly TaskOutcome[],
  history: ReadonlyMap<string, BaseRate>,
  t: Thresholds = DEFAULT_THRESHOLDS,
): Candidate[] {
  const variants = cheaperVariants(history, t);
  return byTask(outcomes).flatMap((run) => fromRun(run, history, variants, t));
}
