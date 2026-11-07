import { lineDiff } from './lineDiff';

const base = '# Deploy\nBuild the image.\nPush it.';

describe('lineDiff', () => {
  it('marks identical text as all same', () => {
    expect(lineDiff(base, base).map((l) => l.kind)).toEqual(['same', 'same', 'same']);
  });

  it('marks added lines', () => {
    expect(lineDiff(base, `${base}\nTell the team.`)).toEqual([
      { kind: 'same', text: '# Deploy' },
      { kind: 'same', text: 'Build the image.' },
      { kind: 'same', text: 'Push it.' },
      { kind: 'added', text: 'Tell the team.' },
    ]);
  });

  it('marks removed lines', () => {
    expect(lineDiff(base, '# Deploy\nPush it.')).toEqual([
      { kind: 'same', text: '# Deploy' },
      { kind: 'removed', text: 'Build the image.' },
      { kind: 'same', text: 'Push it.' },
    ]);
  });

  it('shows a changed line as removed then added', () => {
    expect(lineDiff(base, '# Deploy\nBuild the image with cache.\nPush it.')).toEqual([
      { kind: 'same', text: '# Deploy' },
      { kind: 'removed', text: 'Build the image.' },
      { kind: 'added', text: 'Build the image with cache.' },
      { kind: 'same', text: 'Push it.' },
    ]);
  });

  it('handles empty sides', () => {
    expect(lineDiff('', '')).toEqual([]);
    expect(lineDiff('', 'a')).toEqual([{ kind: 'added', text: 'a' }]);
    expect(lineDiff('a', '')).toEqual([{ kind: 'removed', text: 'a' }]);
  });
});
