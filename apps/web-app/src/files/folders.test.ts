import type { SharedFile } from '@magnet/api-contract';
import {
  breadcrumbs,
  entryLabel,
  filesUnder,
  folderTree,
  formatSize,
  isProtectedRoot,
  joinPath,
  listFolder,
  nearestFolder,
  visibleCount,
  wouldVanish,
  type FolderNames,
} from './folders';
import { canCreateFolderIn, canMoveInto, validateFolderName } from './folderRules';

const file = (path: string, updated_at = '2025-01-01T00:00:00.000Z'): SharedFile => ({
  path,
  size: 1,
  sha256: 'a'.repeat(64),
  version: 1,
  updated_at,
  last_actor: { kind: 'user', id: 'u1' },
});

describe('listFolder', () => {
  const files = [
    file('b.txt'),
    file('docs/a.md', '2025-01-02T00:00:00.000Z'),
    file('docs/deep/c.md', '2025-01-05T00:00:00.000Z'),
    file('a.txt'),
    file('other/x.md'),
  ];

  it('lists folders first, then files, each sorted by name', () => {
    expect(listFolder(files, '').map((entry) => `${entry.kind}:${entry.name}`)).toEqual([
      'folder:docs',
      'folder:other',
      'file:a.txt',
      'file:b.txt',
    ]);
  });

  it('lists the agents and rooms folders after the user folders and files at the root only', () => {
    const withAppFolders = [file('rooms/r1/y.md'), file('agents/x.md'), file('zed/y.md'), ...files];
    expect(listFolder(withAppFolders, '').map((entry) => entry.path)).toEqual([
      'docs',
      'other',
      'zed',
      'a.txt',
      'b.txt',
      'agents',
      'rooms',
    ]);
    const nested = listFolder([file('docs/agents/x.md'), file('docs/a.md')], 'docs');
    expect(nested.map((entry) => entry.path)).toEqual(['docs/agents', 'docs/a.md']);
  });

  it('labels a room with its title and an agent with its handle, the id when unknown', () => {
    const names: FolderNames = {
      rooms: new Map([['r1', 'Planning']]),
      agents: new Map([['ag1', '@researcher']]),
    };
    const rooms = listFolder([file('rooms/r1/a.md'), file('rooms/r2/b.md')], 'rooms', names);
    expect(rooms.map(entryLabel)).toEqual(['Planning', 'r2']);
    const agents = listFolder([file('agents/ag1/c.md'), file('agents/ag9/d.md')], 'agents', names);
    expect(agents.map(entryLabel)).toEqual(['@researcher', 'ag9']);
    expect(listFolder([file('rooms/r1/a.md')], '')[0]).toMatchObject({ label: 'Room folders' });
  });

  it('counts files below a folder and reports its newest change', () => {
    const [docs] = listFolder(files, '');
    expect(docs).toMatchObject({ kind: 'folder', path: 'docs', count: 2 });
    expect(docs?.kind === 'folder' && docs.latest.path).toBe('docs/deep/c.md');
  });

  it('lists the inside of a folder', () => {
    expect(listFolder(files, 'docs').map((entry) => entry.path)).toEqual([
      'docs/deep',
      'docs/a.md',
    ]);
  });

  it('does not treat a folder with a shared name prefix as the folder', () => {
    expect(listFolder([file('docs2/a.md')], 'docs')).toEqual([]);
  });
});

describe('placeholders and counts', () => {
  const kept = [file('docs/.keep'), file('docs/a.md'), file('empty/.keep'), file('.keep')];

  it('hides .keep and does not count it', () => {
    expect(listFolder(kept, 'docs').map((entry) => entry.path)).toEqual(['docs/a.md']);
    expect(listFolder(kept, '').map((entry) => entry.path)).toEqual(['docs', 'empty']);
    expect(listFolder(kept, '')[0]).toMatchObject({ count: 1 });
  });

  it('lists a folder holding only .keep with count 0', () => {
    expect(listFolder(kept, '')[1]).toMatchObject({ path: 'empty', count: 0 });
  });

  it('visibleCount skips .keep, filesUnder keeps it', () => {
    expect(visibleCount(kept, 'docs')).toBe(1);
    expect(filesUnder(kept, 'docs')).toHaveLength(2);
  });
});

describe('folder helpers', () => {
  const files = [file('a/b/c.md'), file('a/d.md'), file('x/.keep')];

  it('folderTree lists every ancestor with depth', () => {
    expect(folderTree(files)).toEqual([
      { path: 'a', name: 'a', depth: 0 },
      { path: 'a/b', name: 'b', depth: 1 },
      { path: 'x', name: 'x', depth: 0 },
    ]);
  });

  it('folderTree names a room or agent folder by its title or handle', () => {
    const names: FolderNames = { rooms: new Map([['r1', 'Planning']]), agents: new Map() };
    expect(folderTree([file('rooms/r1/a.md')], names)).toEqual([
      { path: 'rooms', name: 'Room folders', depth: 0 },
      { path: 'rooms/r1', name: 'Planning', depth: 1 },
    ]);
  });

  it('wouldVanish is true only when every file goes', () => {
    expect(wouldVanish(files, 'x', ['x/.keep'])).toBe(true);
    expect(wouldVanish(files, 'a', ['a/d.md'])).toBe(false);
    expect(wouldVanish(files, '', ['a/d.md'])).toBe(false);
  });

  it('nearestFolder walks up to an existing ancestor', () => {
    expect(nearestFolder(files, 'a/b/gone')).toBe('a/b');
    expect(nearestFolder(files, 'nope/deeper')).toBe('');
    expect(nearestFolder(files, 'a')).toBe('a');
  });

  it('isProtectedRoot flags uploads, agents and rooms only', () => {
    expect(isProtectedRoot('uploads')).toBe(true);
    expect(isProtectedRoot('agents')).toBe(true);
    expect(isProtectedRoot('rooms')).toBe(true);
    expect(isProtectedRoot('docs')).toBe(false);
    expect(isProtectedRoot('agents/x')).toBe(false);
    expect(isProtectedRoot('rooms/x')).toBe(false);
  });
});

describe('validateFolderName', () => {
  const none = { names: [] };

  it('accepts a fresh name', () => {
    expect(validateFolderName('new', 'docs', none)).toBe('');
  });

  it('refuses an existing name, a case variant and a file name', () => {
    const siblings = { names: ['docs', 'a.txt'] };
    expect(validateFolderName('docs', '', siblings)).not.toBe('');
    expect(validateFolderName('DOCS', '', siblings)).not.toBe('');
    expect(validateFolderName('a.txt', '', siblings)).not.toBe('');
  });

  it.each([
    ['empty', ''],
    ['slash', 'a/b'],
    ['backslash', 'a\\b'],
    ['dot', '.'],
    ['dot dot', '..'],
    ['control character', 'a\u0007b'],
    ['long name', 'a'.repeat(256)],
  ])('gives a reason for %s', (_label, name) => {
    expect(validateFolderName(name, '', none)).not.toBe('');
  });

  it('gives a reason for a path over 1024 bytes', () => {
    const parent = Array.from({ length: 5 }, () => 'p'.repeat(200)).join('/');
    expect(validateFolderName('n'.repeat(100), parent, none)).not.toBe('');
  });

  it('gives a reason for more than 32 segments', () => {
    const parent = Array.from({ length: 31 }, () => 's').join('/');
    expect(validateFolderName('n', parent, none)).not.toBe('');
    expect(validateFolderName('n', 's/s', none)).toBe('');
  });
});

describe('canCreateFolderIn and canMoveInto', () => {
  it.each([
    ['', true],
    ['docs', true],
    ['uploads', false],
    ['uploads/x', false],
    ['agents', false],
    ['agents/x', true],
    ['rooms', false],
    ['rooms/x', true],
  ])('%s -> %s', (folder, allowed) => {
    expect(canCreateFolderIn(folder)).toBe(allowed);
    expect(canMoveInto(folder)).toBe(allowed);
  });
});

describe('breadcrumbs', () => {
  it('starts at the root', () => {
    expect(breadcrumbs('')).toEqual([{ name: 'Shared files', path: '' }]);
  });

  it('adds one crumb per segment with the cumulative path', () => {
    expect(breadcrumbs('a/b')).toEqual([
      { name: 'Shared files', path: '' },
      { name: 'a', path: 'a' },
      { name: 'b', path: 'a/b' },
    ]);
  });

  it('labels the root agents folder, not deeper folders named agents', () => {
    expect(breadcrumbs('agents/x/agents')).toEqual([
      { name: 'Shared files', path: '' },
      { name: 'Agent folders', path: 'agents' },
      { name: 'x', path: 'agents/x' },
      { name: 'agents', path: 'agents/x/agents' },
    ]);
  });

  it('names a room and an agent crumb by its title or handle', () => {
    const names: FolderNames = {
      rooms: new Map([['r1', 'Planning']]),
      agents: new Map([['ag1', '@researcher']]),
    };
    expect(breadcrumbs('rooms/r1', names)).toEqual([
      { name: 'Shared files', path: '' },
      { name: 'Room folders', path: 'rooms' },
      { name: 'Planning', path: 'rooms/r1' },
    ]);
    expect(breadcrumbs('agents/ag1', names).at(-1)).toEqual({
      name: '@researcher',
      path: 'agents/ag1',
    });
  });
});

describe('joinPath and formatSize', () => {
  it('joins a folder and a name', () => {
    expect(joinPath('', 'a.txt')).toBe('a.txt');
    expect(joinPath('x/y', 'a.txt')).toBe('x/y/a.txt');
  });

  it('formats sizes', () => {
    expect(formatSize(0)).toBe('0 B');
    expect(formatSize(1536)).toBe('1.5 KB');
    expect(formatSize(20 * 1024 * 1024)).toBe('20 MB');
  });
});
