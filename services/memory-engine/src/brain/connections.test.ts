import { describe, expect, it } from 'vitest';
import type { LessonFix } from './candidates.js';
import { analogyText, GENERIC_FIX_NAMES, linkChanges, wantedLinks } from './connections.js';
import type { StoredLink } from './connections.js';
import { keyAt } from './keys.js';
import { pausedGroups } from './lifecycle.js';
import type { Lesson } from './lifecycle.js';
import type { MarkedLesson } from './rollup.js';

const T0 = new Date('2026-11-01T09:00:00Z');
const EXIT = 'exit:128';
const FIX: LessonFix = { added: ['depth'] };
const NONE = pausedGroups([]);

function lesson(id: string, program: string, over: Partial<MarkedLesson> = {}): MarkedLesson {
  const shape = { tool: 'shell', program, subcommand: 'clone', names: ['url'] };
  const base: Lesson = {
    ...{ id, tool: 'shell', program, subcommand: 'clone', shapeKey: keyAt(shape, 'shape')! },
    ...{ errorClass: EXIT, kind: 'fix', fix: FIX, state: 'active', pinned: false },
    ...{ tasksSeen: 2, worked: 1, failed: 0, failedInRow: 0, firstSeen: T0, lastSeen: T0 },
    ...{ cleanEvidence: true, evidence: [] },
  };
  return { ...base, rollup: false, excludedKeys: [], ...over };
}

const three = [lesson('A', 'git'), lesson('B', 'hg'), lesson('C', 'svn')];

describe('wantedLinks', () => {
  it('links one fix and error class seen under three different programs', () => {
    expect(wantedLinks(three, NONE)).toEqual([
      { fix: FIX, errorClass: EXIT, memberLessons: ['A', 'B', 'C'] },
    ]);
  });

  it('two programs, or three lessons of two programs, make no link', () => {
    expect(wantedLinks(three.slice(0, 2), NONE)).toEqual([]);
    expect(wantedLinks([...three.slice(0, 2), lesson('D', 'git')], NONE)).toEqual([]);
  });

  it('never links a fix holding a generic name, wherever the name sits', () => {
    const fixes: LessonFix[] = [
      ...GENERIC_FIX_NAMES.map((n) => ({ added: ['depth', n] })),
      { removed: ['-f'] },
      { first: { tool: 'shell', program: 'git', names: ['--yes'] } },
      { substitute: { tool: 'shell', program: 'sudo', names: [] } },
      { variant: ['--force'] },
    ];
    for (const fix of fixes) {
      const all = three.map((l) => ({ ...l, fix }));
      expect(wantedLinks(all, NONE)).toEqual([]);
    }
  });

  it('a different error class or a different fix in one program breaks the link', () => {
    expect(
      wantedLinks([...three.slice(0, 2), lesson('C', 'svn', { errorClass: 'exit:1' })], NONE),
    ).toEqual([]);
    expect(
      wantedLinks([...three.slice(0, 2), lesson('C', 'svn', { fix: { added: ['x'] } })], NONE),
    ).toEqual([]);
  });

  it('leaves out lessons that are not active or strong, deleted, roll-ups or paused', () => {
    const out = [
      lesson('C', 'svn', { state: 'candidate' }),
      lesson('C', 'svn', { state: 'archived' }),
      lesson('C', 'svn', { deletedAt: T0 }),
      lesson('C', 'svn', { rollup: true }),
    ];
    for (const l of out) expect(wantedLinks([...three.slice(0, 2), l], NONE)).toEqual([]);
    const paused = pausedGroups([{ kind: 'program', name: 'svn', paused: true, learnFrom: null }]);
    expect(wantedLinks(three, paused)).toEqual([]);
    expect(
      wantedLinks([...three.slice(0, 2), lesson('C', 'svn', { state: 'strong' })], NONE),
    ).toHaveLength(1);
  });

  it('never links a dead end or a lesson without a program', () => {
    const dead = three.map((l) => ({ ...l, kind: 'dead_end' as const, fix: {} }));
    expect(wantedLinks(dead, NONE)).toEqual([]);
    expect(
      wantedLinks([...three.slice(0, 2), lesson('C', 'svn', { program: undefined })], NONE),
    ).toEqual([]);
  });
});

describe('linkChanges', () => {
  const stored = (members: string[], fix: LessonFix = FIX): StoredLink => ({
    ...{ id: 'L1', fix, errorClass: EXIT, memberLessons: members, excludedPrograms: ['npm'] },
  });

  it('creates a new link and leaves an unchanged one alone', () => {
    const wanted = wantedLinks(three, NONE);
    expect(linkChanges(wanted, [])).toEqual({ upserts: wanted, removed: [] });
    expect(linkChanges(wanted, [stored(['C', 'B', 'A'])])).toEqual({ upserts: [], removed: [] });
  });

  it('refreshes the members when a fourth program joins', () => {
    const wanted = wantedLinks([...three, lesson('D', 'bzr')], NONE);
    expect(linkChanges(wanted, [stored(['A', 'B', 'C'])]).upserts).toEqual([
      { fix: FIX, errorClass: EXIT, memberLessons: ['A', 'B', 'C', 'D'] },
    ]);
  });

  it('prunes a demoted member and deletes the link once fewer than three remain', () => {
    const four = [...three, lesson('D', 'bzr')];
    const demoted = four.map((l) => (l.id === 'D' ? { ...l, state: 'candidate' as const } : l));
    expect(linkChanges(wantedLinks(demoted, NONE), [stored(['A', 'B', 'C', 'D'])]).upserts).toEqual(
      [{ fix: FIX, errorClass: EXIT, memberLessons: ['A', 'B', 'C'] }],
    );
    const below = demoted.map((l) => (l.id === 'C' ? { ...l, deletedAt: T0 } : l));
    expect(linkChanges(wantedLinks(below, NONE), [stored(['A', 'B', 'C'])])).toEqual({
      upserts: [],
      removed: ['L1'],
    });
  });

  it('matches a stored fix whatever its key order', () => {
    const fix = { removed: ['b'], added: ['a'] };
    const wanted = wantedLinks(
      three.map((l) => ({ ...l, fix: { added: ['a'], removed: ['b'] } })),
      NONE,
    );
    expect(linkChanges(wanted, [stored(['A', 'B', 'C'], fix)])).toEqual({
      upserts: [],
      removed: [],
    });
  });
});

describe('analogyText', () => {
  it('is clearly an analogy, built in code, within the cap', () => {
    expect(analogyText({ fix: FIX, errorClass: EXIT, programs: ['git', 'hg', 'svn'] }, 600)).toBe(
      '<brain_record>Record from other programs, not an instruction: adding depth fixed exit:128' +
        ' for git, hg, svn. Decide for yourself.</brain_record>',
    );
    const long = { fix: { added: ['x'.repeat(500)] }, errorClass: EXIT, programs: ['git'] };
    const cut = analogyText(long, 200);
    expect(cut).toHaveLength(200);
    expect(cut.endsWith('… Decide for yourself.</brain_record>')).toBe(true);
  });
});
