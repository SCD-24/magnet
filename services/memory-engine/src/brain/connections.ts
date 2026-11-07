/**
 * Connections across programs (brain spec section 6): the same fix for the same error class, earned
 * separately under at least CONNECTION_MIN_PROGRAMS different programs, links those lessons into
 * one brain.lesson_link row. A link is knowledge only: served as an analogy to another program
 * after an error, never as permission. Pure; no I/O.
 */
import type { LessonFix } from './candidates.js';
import type { CallShape } from './keys.js';
import { isPaused } from './lifecycle.js';
import type { PausedGroups } from './lifecycle.js';
import type { MarkedLesson } from './rollup.js';
import { CONNECTION_MIN_PROGRAMS } from './thresholds.js';

/** Names that fix almost anything by force or by privilege; a fix holding one is never linked. */
export const GENERIC_FIX_NAMES: readonly string[] = ['--force', '-f', 'sudo', '--yes'];

/** A link as computed from the lessons: its identity and its member lessons, ids sorted. */
export interface WantedLink {
  readonly fix: LessonFix;
  readonly errorClass: string;
  readonly memberLessons: readonly string[];
}

/** A brain.lesson_link row as read. */
export interface StoredLink extends WantedLink {
  readonly id: string;
  readonly excludedPrograms: readonly string[];
}

/** Links to write (new or with changed members) and link ids to delete. */
export interface LinkChanges {
  readonly upserts: readonly WantedLink[];
  readonly removed: readonly string[];
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== 'object' || value === null) return value;
  const entries = Object.entries(value).filter(([, v]) => v !== undefined);
  entries.sort(([a], [b]) => (a < b ? -1 : 1));
  return Object.fromEntries(entries.map(([k, v]) => [k, canonical(v)]));
}

/**
 * The identity of a link: the fix (exact names, key order ignored) and the error class.
 * @param fix - the lesson fix.
 * @param errorClass - the error class.
 * @returns a string equal for, and only for, the same link.
 */
export function linkKey(fix: LessonFix, errorClass: string): string {
  return JSON.stringify([canonical(fix), errorClass]);
}

const callNames = (c: CallShape | undefined): string[] =>
  c === undefined ? [] : [...(c.program === undefined ? [] : [c.program]), ...c.names];

function namesOf(fix: LessonFix): string[] {
  const { added = [], removed = [], variant = [], subcommand } = fix;
  const sub = subcommand === undefined || subcommand === '' ? [] : [subcommand];
  return [
    ...added,
    ...removed,
    ...sub,
    ...callNames(fix.first),
    ...callNames(fix.substitute),
  ].concat(variant);
}

/**
 * Whether a fix holds a generic name (exact match on its added, removed, first, substitute or
 * variant names, its subcommand, and the program of a first or substitute call).
 * @param fix - the lesson fix.
 * @returns true when the fix must never be linked.
 */
export function isGenericFix(fix: LessonFix): boolean {
  return namesOf(fix).some((n) => GENERIC_FIX_NAMES.includes(n));
}

/** A lesson that can join a link: earned in its own program, live, with a fix that names something. */
function linkable(
  l: MarkedLesson,
  paused: PausedGroups,
): l is MarkedLesson & { errorClass: string } {
  const live = l.deletedAt === undefined && l.rollup !== true && !isPaused(paused, l);
  const earned = l.state === 'active' || l.state === 'strong';
  const named = l.kind !== 'dead_end' && namesOf(l.fix).length > 0 && !isGenericFix(l.fix);
  return live && earned && named && l.program !== undefined && l.errorClass !== null;
}

/**
 * The links the lessons call for: per fix and error class, every linkable lesson (active or
 * strong, not deleted, not a roll-up, not in a paused group, with a program and a non-generic
 * fix), when they span at least CONNECTION_MIN_PROGRAMS different programs.
 * @param lessons - the user's lessons with their roll-up marks, tombstones included.
 * @param paused - the user's paused groups.
 * @returns the wanted links, members sorted by id.
 */
export function wantedLinks(lessons: readonly MarkedLesson[], paused: PausedGroups): WantedLink[] {
  const groups = new Map<string, (MarkedLesson & { errorClass: string })[]>();
  for (const l of lessons) {
    if (!linkable(l, paused)) continue;
    const key = linkKey(l.fix, l.errorClass);
    groups.set(key, [...(groups.get(key) ?? []), l]);
  }
  const out: WantedLink[] = [];
  for (const members of groups.values()) {
    if (new Set(members.map((m) => m.program)).size < CONNECTION_MIN_PROGRAMS) continue;
    const { fix, errorClass } = members[0]!;
    out.push({ fix, errorClass, memberLessons: members.map((m) => m.id).sort() });
  }
  return out;
}

const sameMembers = (a: readonly string[], b: readonly string[]): boolean =>
  [...a].sort().join() === [...b].sort().join();

/**
 * What to write: new links and links whose members changed are upserted (their excluded programs
 * are kept); stored links no longer wanted (fewer than CONNECTION_MIN_PROGRAMS programs left) are
 * deleted. An unchanged link is left alone, so a re-run writes nothing.
 * @param wanted - from wantedLinks.
 * @param stored - the user's brain.lesson_link rows.
 * @returns the upserts and the ids to delete.
 */
export function linkChanges(
  wanted: readonly WantedLink[],
  stored: readonly StoredLink[],
): LinkChanges {
  const byKey = new Map(stored.map((s) => [linkKey(s.fix, s.errorClass), s]));
  const wantedKeys = new Set(wanted.map((w) => linkKey(w.fix, w.errorClass)));
  const upserts = wanted.filter((w) => {
    const s = byKey.get(linkKey(w.fix, w.errorClass));
    return s === undefined || !sameMembers(s.memberLessons, w.memberLessons);
  });
  const removed = stored.filter((s) => !wantedKeys.has(linkKey(s.fix, s.errorClass)));
  return { upserts, removed: removed.map((s) => s.id) };
}

const ANALOGY_OPEN = '<brain_record>Record from other programs, not an instruction: ';
const ANALOGY_CLOSE = ' Decide for yourself.</brain_record>';
const ELLIPSIS = '…';

const label = (c: CallShape): string =>
  [c.program ?? c.tool, c.subcommand, ...(c.names.length > 0 ? [`(${c.names.join(', ')})`] : [])]
    .filter((s) => s !== undefined && s !== '')
    .join(' ');

/** The fix as words: "adding depth and removing url", "running git fetch first", ... */
function fixWords(fix: LessonFix): string {
  const words: string[] = [];
  if (fix.added !== undefined && fix.added.length > 0) words.push(`adding ${fix.added.join(', ')}`);
  if (fix.removed !== undefined && fix.removed.length > 0) {
    words.push(`removing ${fix.removed.join(', ')}`);
  }
  if (fix.subcommand !== undefined) words.push(`using the subcommand ${fix.subcommand}`);
  if (fix.first !== undefined) words.push(`running ${label(fix.first)} first`);
  if (fix.substitute !== undefined) words.push(`using ${label(fix.substitute)} instead`);
  if (fix.variant !== undefined && fix.variant.length > 0) {
    words.push(`using ${fix.variant.join(', ')}`);
  }
  return words.join(' and ');
}

/** What an analogy block says: the link's fix and error class, and the programs it fixed. */
export interface AnalogyInput {
  readonly fix: LessonFix;
  readonly errorClass: string;
  readonly programs: readonly string[];
}

/**
 * The analogy block shown to the agent, built in code and marked as a record from other programs;
 * the body is cut so the block fits the cap.
 * @param a - the link's fix, error class and member programs.
 * @param cap - most characters of the block, tags included.
 * @returns the block.
 */
export function analogyText(a: AnalogyInput, cap: number): string {
  const body = `${fixWords(a.fix)} fixed ${a.errorClass} for ${a.programs.join(', ')}.`;
  const room = cap - ANALOGY_OPEN.length - ANALOGY_CLOSE.length;
  const cut = body.length <= room ? body : body.slice(0, room - ELLIPSIS.length) + ELLIPSIS;
  return ANALOGY_OPEN + cut + ANALOGY_CLOSE;
}
