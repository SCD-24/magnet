/**
 * Roll-up of lessons (brain spec section 6): lessons with the same fix at sibling keys under one
 * parent key yield one parent lesson at that key. The children stay; lookup prefers the most
 * specific key, so a child still wins where it exists. Pure; no I/O.
 */
import { identityOf } from './candidates.js';
import { levelOf, parents } from './keys.js';
import { applyEvidence, isPaused } from './lifecycle.js';
import type { LearnRun, Lesson, LessonEvidence } from './lifecycle.js';
import { DEFAULT_THRESHOLDS } from './thresholds.js';
import type { Thresholds } from './thresholds.js';

/** The roll-up columns of brain.lesson. */
export interface RollupMarks {
  /** The lesson is a parent rolled up from its children. */
  readonly rollup: boolean;
  /** Shape keys split back out of a roll-up: it no longer applies to calls of these keys. */
  readonly excludedKeys: readonly string[];
}

/** A lesson with its roll-up marks, when they were read; absent marks mean a plain lesson. */
export type MarkedLesson = Lesson & Partial<RollupMarks>;

/**
 * Whether a roll-up lesson was split back out of the call's exact shape key.
 * @param lesson - the lesson.
 * @param shapeKey - the call's exact shape key.
 * @returns true for a roll-up whose excluded keys hold the call's key.
 */
export function excludes(lesson: MarkedLesson, shapeKey: string): boolean {
  return lesson.rollup === true && (lesson.excludedKeys ?? []).includes(shapeKey);
}

interface Group {
  readonly parentKey: string;
  readonly members: Lesson[];
}

function member(l: MarkedLesson, run: LearnRun): boolean {
  const live = l.rollup !== true && l.deletedAt === undefined && !isPaused(run.paused, l);
  return live && (l.state === 'active' || l.state === 'strong');
}

/** The key one level below the parent on the way down to the shape key. */
function childUnder(shapeKey: string, parentKey: string): string | undefined {
  const chain = [shapeKey, ...parents(shapeKey)];
  return chain[chain.indexOf(parentKey) - 1];
}

/** A group counts at its nearest common key only: its members sit under two or more children. */
function spans(g: Group): boolean {
  return new Set(g.members.map((m) => childUnder(m.shapeKey, g.parentKey))).size > 1;
}

/** Members by parent key and identity; one program per group (links across programs differ). */
function groupsOf(members: readonly Lesson[]): Group[] {
  const out = new Map<string, Group>();
  for (const m of members) {
    for (const parentKey of parents(m.shapeKey)) {
      const id = JSON.stringify([m.program ?? '', identityOf({ ...m, shapeKey: parentKey })]);
      const g = out.get(id) ?? { parentKey, members: [] };
      g.members.push(m);
      out.set(id, g);
    }
  }
  return [...out.values()].filter(spans);
}

/** The members' confirming evidence, once per event, as observations of the parent. */
function evidenceOf(g: Group): LessonEvidence[] {
  const rows = new Map<string, LessonEvidence>();
  for (const e of g.members.flatMap((m) => m.evidence)) {
    if (e.outcome !== 'observed' && e.outcome !== 'followed_worked') continue;
    if (!rows.has(e.eventId)) rows.set(e.eventId, { ...e, outcome: 'observed' });
  }
  return [...rows.values()].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
}

function grown(parent: MarkedLesson, g: Group, t: Thresholds): MarkedLesson {
  const next = evidenceOf(g).reduce((l, e) => applyEvidence(l, { ...e, clean: false }, t), parent);
  const clean = g.members.every((m) => m.cleanEvidence);
  return clean === next.cleanEvidence ? next : { ...next, cleanEvidence: clean };
}

function newParent(id: string, g: Group, t: Thresholds): MarkedLesson {
  const { tool, program, subcommand, errorClass, kind, fix } = g.members[0]!;
  const level = levelOf(g.parentKey);
  const first = evidenceOf(g)[0]!.occurredAt;
  const empty: MarkedLesson = {
    ...{ id, tool, program: level === 'tool' ? undefined : program, errorClass, kind, fix },
    ...{ subcommand: level === 'subcommand' ? subcommand : undefined, shapeKey: g.parentKey },
    ...{ state: 'candidate', pinned: false, cleanEvidence: false, rollup: true, excludedKeys: [] },
    ...{ tasksSeen: 0, worked: 0, failed: 0, failedInRow: 0, evidence: [] },
    ...{ firstSeen: first, lastSeen: first },
  };
  const built = grown(empty, g, t);
  return { ...built, state: built.tasksSeen >= t.activationTasks ? 'active' : 'candidate' };
}

/**
 * One roll-up pass: where two or more active or strong lessons (not deleted, not paused, not
 * roll-ups) at different shapes under one parent key share their fix, error class and kind, one
 * parent lesson at the nearest such key, rolled up, clean only when every member is. A new parent
 * is active once its members' evidence spans the activation tasks, else a candidate; an existing
 * one takes the new member evidence through the lifecycle. A deleted or pinned parent, or a plain
 * lesson already holding that identity, is never touched, so a deleted roll-up is never recreated.
 * @param lessons - the user's lessons with their marks, tombstones included.
 * @param run - id source, paused groups and thresholds.
 * @returns the parents new or changed by this pass.
 */
export function rollUps(lessons: readonly MarkedLesson[], run: LearnRun): MarkedLesson[] {
  const t = run.thresholds ?? DEFAULT_THRESHOLDS;
  const byIdentity = new Map(lessons.map((l) => [identityOf(l), l]));
  const out: MarkedLesson[] = [];
  for (const g of groupsOf(lessons.filter((l) => member(l, run)))) {
    const known = byIdentity.get(identityOf({ ...g.members[0]!, shapeKey: g.parentKey }));
    if (known === undefined) {
      out.push(newParent(run.nextId(), g, t));
      continue;
    }
    if (known.rollup !== true || known.pinned || known.deletedAt !== undefined) continue;
    const next = grown(known, g, t);
    if (next !== known) out.push(next);
  }
  return out;
}
