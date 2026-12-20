import { identityOf } from './candidates.js';
import { levelOf, parents } from './keys.js';
import { applyEvidence, isPaused } from './lifecycle.js';
import type { LearnRun, Lesson, LessonEvidence } from './lifecycle.js';
import { DEFAULT_THRESHOLDS } from './thresholds.js';
import type { Thresholds } from './thresholds.js';

export interface RollupMarks {
  readonly rollup: boolean;
  readonly excludedKeys: readonly string[];
}

export type MarkedLesson = Lesson & Partial<RollupMarks>;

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

function childUnder(shapeKey: string, parentKey: string): string | undefined {
  const chain = [shapeKey, ...parents(shapeKey)];
  return chain[chain.indexOf(parentKey) - 1];
}

function spans(g: Group): boolean {
  return new Set(g.members.map((m) => childUnder(m.shapeKey, g.parentKey))).size > 1;
}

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
