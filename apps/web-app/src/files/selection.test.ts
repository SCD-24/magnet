import { deletePlan, rangeKeys, selectableKeys } from './selection';
import { listFolder } from './folders';
import { AGENT, ME, file } from './sharedFilesView-harness';

describe('rangeKeys', () => {
  const order = ['a', 'b', 'c', 'd'];

  it('spans the anchor and the target in either direction', () => {
    expect(rangeKeys(order, 'b', 'd')).toEqual(['b', 'c', 'd']);
    expect(rangeKeys(order, 'd', 'b')).toEqual(['b', 'c', 'd']);
  });

  it('is only the target without a known anchor', () => {
    expect(rangeKeys(order, undefined, 'c')).toEqual(['c']);
    expect(rangeKeys(order, 'gone', 'c')).toEqual(['c']);
  });
});

describe('selectableKeys', () => {
  it('leaves out the app-owned folders', () => {
    const entries = listFolder(
      [file('agents/x.md', AGENT), file('uploads/t/a.png', ME), file('docs/a.md', ME)],
      '',
    );
    expect(selectableKeys(entries)).toEqual(['folder:docs']);
  });
});

describe('deletePlan', () => {
  it('expands folders to every file below them, placeholders included', () => {
    const files = [
      file('docs/a.md', ME),
      file('docs/deep/b.md', ME),
      file('docs/.keep', ME),
      file('top.txt', ME),
      file('other.txt', ME),
    ];
    const entries = listFolder(files, '').filter((entry) => entry.name !== 'other.txt');
    const plan = deletePlan(files, entries);
    expect(plan.targets.map((target) => target.path)).toEqual([
      'docs/a.md',
      'docs/deep/b.md',
      'docs/.keep',
      'top.txt',
    ]);
    expect(plan).toMatchObject({ files: 1, folders: 1, visible: 3 });
  });
});
