import { describe, expect, it } from 'vitest';
import { FUSION_K, SNIPPET_MAX_CHARS } from '@magnet/api-contract/retrieval';
import { OR_TERMS_MAX, fuse, orTerms, snippet } from './rank.js';

const row = (id: string, at = '2026-01-01T00:00:00.000Z') => ({ id, at });

/** True when the string has no lone surrogate. */
const wellFormed = (s: string): boolean =>
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

describe('fuse', () => {
  it('ranks a hit in both legs above a hit in one', () => {
    const fused = fuse([row('a'), row('both')], [row('both'), row('b')]);
    expect(fused.map((r) => r.id)).toEqual(['both', 'a', 'b']);
    expect(fused[0]!.score).toBeCloseTo(1 / (FUSION_K + 2) + 1 / (FUSION_K + 1));
  });

  it('orders equal scores by the newer at, then by id', () => {
    const fused = fuse(
      [row('old', '2026-01-01T00:00:00Z'), row('y', '2026-03-01T00:00:00Z')],
      [row('new', '2026-02-01T00:00:00Z'), row('x', '2026-03-01T00:00:00Z')],
    );
    expect(fused.map((r) => r.id)).toEqual(['new', 'old', 'x', 'y']);
  });

  it('is repeatable whatever the input order of equal rows', () => {
    const a = fuse([row('p')], [row('q')]);
    const b = fuse([row('q')], [row('p')]);
    expect(a.map((r) => r.id)).toEqual(b.map((r) => r.id));
  });

  it('handles an empty leg and two empty legs', () => {
    expect(fuse([], [row('v1'), row('v2')]).map((r) => r.id)).toEqual(['v1', 'v2']);
    expect(fuse([row('k1')], []).map((r) => r.id)).toEqual(['k1']);
    expect(fuse([], [])).toEqual([]);
  });

  it('counts a repeated id in one leg once, at its best rank', () => {
    const [only] = fuse([row('a'), row('a')], [], 10);
    expect(only!.score).toBeCloseTo(1 / 11);
  });

  it('keeps the rows own fields', () => {
    const [top] = fuse([{ ...row('a'), title: 'T' }], []);
    expect(top).toMatchObject({ id: 'a', title: 'T' });
  });
});

describe('orTerms', () => {
  it('keeps distinct lowercased words of two or more letters or digits', () => {
    expect(orTerms("Hello, WORLD! hello-world a b2 x 42 don't")).toEqual([
      'hello',
      'world',
      'b2',
      '42',
      'don',
    ]);
  });

  it('gives nothing for punctuation only', () => {
    expect(orTerms('!!! ... --- ??? ()[]{}')).toEqual([]);
  });

  it('keeps non-Latin words whole', () => {
    expect(orTerms('Привет мир, 東京 タワー; हिन्दी')).toEqual([
      'привет',
      'мир',
      '東京',
      'タワー',
      'हिन्दी',
    ]);
  });

  it('stops at the first max terms of a long input', () => {
    const query = Array.from({ length: 2_000 }, (_, i) => `w${i}`)
      .join(' ')
      .slice(0, 5_000);
    expect(query).toHaveLength(5_000);
    const terms = orTerms(query);
    expect(terms).toHaveLength(OR_TERMS_MAX);
    expect(terms[0]).toBe('w0');
    expect(terms.at(-1)).toBe(`w${OR_TERMS_MAX - 1}`);
    expect(orTerms(query, 3)).toEqual(['w0', 'w1', 'w2']);
  });
});

describe('snippet', () => {
  const words = (from: number, count: number): string =>
    Array.from({ length: count }, (_, i) => `word${from + i}`).join(' ');

  it('returns short content whole', () => {
    expect(snippet('  a short chunk ', ['chunk'])).toBe('a short chunk');
  });

  it('centres on the first matching term and cuts on word boundaries', () => {
    const content = `${words(0, 200)} NEEDLE ${words(200, 200)}`;
    const out = snippet(content, ['needle', 'word399'], 100);
    expect(out.length).toBeLessThanOrEqual(100);
    expect(out).toContain('NEEDLE');
    expect(content).toContain(out);
    expect(out).toMatch(/^word\d+ .* word\d+$/);
    const at = content.indexOf(out);
    expect(content[at - 1]).toBe(' ');
    expect(content[at + out.length]).toBe(' ');
  });

  it('starts at the beginning when no term matches', () => {
    const content = words(0, 400);
    const out = snippet(content, ['absent']);
    expect(out.length).toBeLessThanOrEqual(SNIPPET_MAX_CHARS);
    expect(out.startsWith('word0 word1')).toBe(true);
    expect(content[out.length]).toBe(' ');
  });

  it('stays within bounds at the end of the content and with regex characters in terms', () => {
    const content = `${words(0, 300)} (end)`;
    const out = snippet(content, ['(end)'], 80);
    expect(out.length).toBeLessThanOrEqual(80);
    expect(out.endsWith('(end)')).toBe(true);
  });

  it('cuts content without whitespace without splitting a surrogate pair', () => {
    const out = snippet('\u{1F600}'.repeat(500), ['zz'], 101);
    expect(out.length).toBeLessThanOrEqual(101);
    expect(wellFormed(out)).toBe(true);
  });
});
