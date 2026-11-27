import {
  EMPTY_SECTIONS,
  MAX_SECTIONS,
  createSection,
  deleteSection,
  loadSections,
  moveAgent,
  moveSection,
  pruneUnknown,
  renameSection,
  saveSections,
  sectionsKey,
  setSectionOpen,
  validateName,
  type RailSectionsState,
} from './railSections';

const state = (...sections: Array<[string, string, string[]?]>): RailSectionsState => ({
  v: 1,
  sections: sections.map(([id, name, agentIds]) => ({
    id,
    name,
    open: true,
    agentIds: agentIds ?? [],
  })),
});

beforeEach(() => window.localStorage.clear());

describe('loadSections / saveSections', () => {
  it('reads missing storage as no sections', () => {
    expect(loadSections('ann')).toEqual(EMPTY_SECTIONS);
  });

  it.each(['not json', '[]', '{"v":2,"sections":[]}', '{"v":1,"sections":"x"}', 'null', '7'])(
    'reads %s as no sections',
    (raw) => {
      window.localStorage.setItem(sectionsKey('ann'), raw);
      expect(loadSections('ann')).toEqual(EMPTY_SECTIONS);
    },
  );

  it('round-trips and is keyed per user', () => {
    const s = state(['a', 'Work', ['1', '2']]);
    saveSections('ann', s);
    expect(loadSections('ann')).toEqual(s);
    expect(loadSections('bob')).toEqual(EMPTY_SECTIONS);
    expect(window.localStorage.getItem('magnet.rail.sections.ann')).not.toBeNull();
  });

  it('drops malformed sections, duplicate ids, repeated agents and sections past the cap', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      id: `s${i}`,
      name: `S${i}`,
      open: true,
      agentIds: [],
    }));
    const raw = {
      v: 1,
      sections: [
        { id: 'a', name: 'A', open: true, agentIds: ['1', '2'] },
        { id: 'a', name: 'Dup', open: true, agentIds: [] },
        { id: 'b', name: 'B', open: false, agentIds: ['2', '3'] },
        { id: 'c', name: 5, open: true, agentIds: [] },
        { id: 'd', name: 'D', open: true, agentIds: [1] },
        ...many,
      ],
    };
    window.localStorage.setItem(sectionsKey('ann'), JSON.stringify(raw));
    const loaded = loadSections('ann');
    expect(loaded.sections).toHaveLength(MAX_SECTIONS);
    expect(loaded.sections.slice(0, 2)).toEqual([
      { id: 'a', name: 'A', open: true, agentIds: ['1', '2'] },
      { id: 'b', name: 'B', open: false, agentIds: ['3'] },
    ]);
  });

  it('ignores storage that throws', () => {
    const get = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const set = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(loadSections('ann')).toEqual(EMPTY_SECTIONS);
    expect(saveSections('ann', state(['a', 'Work']))).toBe(false);
    get.mockRestore();
    set.mockRestore();
  });
});

describe('saveSections result', () => {
  it('is true when the write worked', () => {
    window.localStorage.clear();
    expect(saveSections('ann', state(['a', 'Work']))).toBe(true);
  });
});

describe('validateName', () => {
  it('trims and accepts a name', () => {
    expect(validateName('  Work  ', EMPTY_SECTIONS)).toEqual({ ok: true, name: 'Work' });
  });

  it('refuses an empty or blank name', () => {
    expect(validateName('   ', EMPTY_SECTIONS)).toEqual({ ok: false, error: 'Enter a name.' });
  });

  it('accepts 40 characters and refuses 41', () => {
    expect(validateName('x'.repeat(40), EMPTY_SECTIONS).ok).toBe(true);
    expect(validateName('x'.repeat(41), EMPTY_SECTIONS)).toEqual({
      ok: false,
      error: 'Use 40 characters or fewer.',
    });
  });

  it('refuses a duplicate ignoring case, but lets a section keep its own name', () => {
    const s = state(['a', 'Work']);
    expect(validateName(' work ', s)).toEqual({
      ok: false,
      error: 'You already have a section called "work".',
    });
    expect(validateName('WORK', s, 'a').ok).toBe(true);
  });

  it('refuses an eleventh section, but renaming is still allowed at the cap', () => {
    const full = state(
      ...Array.from({ length: MAX_SECTIONS }, (_, i): [string, string] => [`s${i}`, `S${i}`]),
    );
    expect(validateName('New', full)).toEqual({
      ok: false,
      error: 'You can have up to 10 sections.',
    });
    expect(validateName('New', full, 's0').ok).toBe(true);
  });
});

describe('section changes', () => {
  it('creates an open, empty section at the end', () => {
    const next = createSection(state(['a', 'Work']), ' Home ', 'h');
    expect(next.sections[1]).toEqual({ id: 'h', name: 'Home', open: true, agentIds: [] });
  });

  it('does not create with a bad name or past the cap', () => {
    const s = state(['a', 'Work']);
    expect(createSection(s, 'work', 'x')).toBe(s);
    expect(createSection(s, '', 'x')).toBe(s);
  });

  it('renames, and ignores a bad name or unknown id', () => {
    const s = state(['a', 'Work'], ['b', 'Home']);
    expect(renameSection(s, 'a', 'Office').sections[0]?.name).toBe('Office');
    expect(renameSection(s, 'a', 'home')).toBe(s);
    expect(renameSection(s, 'zzz', 'Office')).toBe(s);
  });

  it('deleting a section leaves its agents in no section', () => {
    const s = state(['a', 'Work', ['1']], ['b', 'Home', ['2']]);
    const next = deleteSection(s, 'a');
    expect(next.sections.map((x) => x.id)).toEqual(['b']);
    expect(next.sections.flatMap((x) => x.agentIds)).toEqual(['2']);
  });

  it('moves a section up and down, and stays put at the ends', () => {
    const s = state(['a', 'A'], ['b', 'B'], ['c', 'C']);
    expect(moveSection(s, 'b', 'up').sections.map((x) => x.id)).toEqual(['b', 'a', 'c']);
    expect(moveSection(s, 'b', 'down').sections.map((x) => x.id)).toEqual(['a', 'c', 'b']);
    expect(moveSection(s, 'a', 'up')).toBe(s);
    expect(moveSection(s, 'c', 'down')).toBe(s);
    expect(moveSection(s, 'zzz', 'up')).toBe(s);
  });

  it('opens and closes a section', () => {
    expect(setSectionOpen(state(['a', 'A']), 'a', false).sections[0]?.open).toBe(false);
  });
});

describe('moveAgent', () => {
  it('removes the agent from the previous section', () => {
    const next = moveAgent(state(['a', 'A', ['1']], ['b', 'B']), '1', 'b');
    expect(next.sections.map((x) => x.agentIds)).toEqual([[], ['1']]);
  });

  it('moves to no section', () => {
    const next = moveAgent(state(['a', 'A', ['1']]), '1', null);
    expect(next.sections[0]?.agentIds).toEqual([]);
  });

  it('an unknown target leaves the agent in no section', () => {
    const next = moveAgent(state(['a', 'A', ['1']]), '1', 'zzz');
    expect(next.sections[0]?.agentIds).toEqual([]);
  });

  it('does not list an agent twice when moved to its own section', () => {
    expect(moveAgent(state(['a', 'A', ['1']]), '1', 'a').sections[0]?.agentIds).toEqual(['1']);
  });
});

describe('pruneUnknown', () => {
  it('drops only ids that are in neither list, and keeps section order', () => {
    const s = state(['a', 'A', ['1', 'gone']], ['b', 'B', ['2']]);
    const next = pruneUnknown(s, new Set(['1', '3']), new Set(['2']));
    expect(next.sections.map((x) => x.agentIds)).toEqual([['1'], ['2']]);
  });

  it('keeps an agent that is only in the archived list', () => {
    const s = state(['a', 'A', ['1']]);
    expect(pruneUnknown(s, new Set(), new Set(['1']))).toBe(s);
  });

  it('returns the same object when nothing changes', () => {
    const s = state(['a', 'A', ['1']]);
    expect(pruneUnknown(s, new Set(['1']), new Set())).toBe(s);
  });
});
