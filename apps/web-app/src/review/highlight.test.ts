import { findHighlights } from './highlight';

const of = (text: string, kind: string): string[] =>
  findHighlights(text)
    .filter((s) => s.kind === kind)
    .map((s) => s.text);

describe('findHighlights', () => {
  it('finds urls without trailing punctuation', () => {
    expect(
      of('See https://docs.example.com/guide?x=1, then (http://localhost:3000/a).', 'url'),
    ).toEqual(['https://docs.example.com/guide?x=1', 'http://localhost:3000/a']);
  });

  it('finds hostnames and ips, and does not repeat a host inside a url', () => {
    const text = 'Connect to db.internal or 10.0.0.12:5432, docs at https://example.com/x.';
    expect(of(text, 'host')).toEqual(['db.internal']);
    expect(of(text, 'ip')).toEqual(['10.0.0.12:5432']);
    expect(of(text, 'url')).toEqual(['https://example.com/x']);
  });

  it('does not mark file names or versions as addresses', () => {
    const text = 'Edit config.yaml and README.md, upgrade to v1.2.3 or 2.0.';
    expect(of(text, 'host')).toEqual([]);
    expect(of(text, 'ip')).toEqual([]);
  });

  it('finds command lines, with or without a prompt', () => {
    const text = 'Run this:\n$ pnpm install\n  git status\nThen think about git.';
    expect(of(text, 'command')).toEqual(['$ pnpm install', 'git status']);
  });

  it('marks every non-empty line inside a code fence', () => {
    const text = 'Intro\n```bash\nmake build\n\n./run.sh --fast\n```\nOutro';
    expect(of(text, 'command')).toEqual(['make build', './run.sh --fast']);
  });

  it('gives offsets that slice back to the text and sorts spans', () => {
    const text = 'curl https://example.com/x';
    const spans = findHighlights(text);
    expect(spans.map((s) => s.kind)).toEqual(['command', 'url']);
    for (const s of spans) expect(text.slice(s.start, s.end)).toBe(s.text);
  });

  it('returns nothing for plain prose', () => {
    expect(findHighlights('Keep notes short and kind.')).toEqual([]);
  });
});
