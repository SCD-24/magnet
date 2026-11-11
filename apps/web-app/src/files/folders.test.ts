import type { SharedFile } from '@magnet/api-contract';
import { breadcrumbs, formatSize, joinPath, listFolder } from './folders';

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

  it('lists the agents folder after the user folders and files at the root only', () => {
    const withAgents = [file('agents/x.md'), file('zed/y.md'), ...files];
    expect(listFolder(withAgents, '').map((entry) => entry.path)).toEqual([
      'docs',
      'other',
      'zed',
      'a.txt',
      'b.txt',
      'agents',
    ]);
    const nested = listFolder([file('docs/agents/x.md'), file('docs/a.md')], 'docs');
    expect(nested.map((entry) => entry.path)).toEqual(['docs/agents', 'docs/a.md']);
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
