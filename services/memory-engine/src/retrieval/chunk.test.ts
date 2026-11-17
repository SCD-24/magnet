import { describe, expect, it } from 'vitest';
import {
  CHUNK_MAX_CHARS,
  CHUNK_OVERLAP_CHARS,
  CHUNK_TARGET_CHARS,
  MAX_CHUNKS_PER_SOURCE,
} from '@magnet/api-contract/retrieval';
import { CHUNKER_VERSION, chunk, normalise, sourceVersion } from './chunk.js';

const sentence = (i: number): string => `Sentence number ${i} talks about topic ${i % 7}.`;
const prose = (sentences: number): string =>
  Array.from({ length: sentences }, (_, i) => sentence(i)).join(' ');

/** Longest suffix of `a` that is also a prefix of `b`. */
const sharedEdge = (a: string, b: string): number => {
  for (let n = Math.min(a.length, b.length); n > 0; n--) if (a.endsWith(b.slice(0, n))) return n;
  return 0;
};

/** True when the string has no lone surrogate. */
const wellFormed = (s: string): boolean =>
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

describe('normalise', () => {
  it('composes to NFC, turns CR LF into LF and drops C0 controls but tab and newline', () => {
    expect(normalise('é\r\na\u0000b\u0007c\td\re')).toBe('é\nabc\tde');
  });

  it('collapses runs of blank lines to one blank line', () => {
    expect(normalise('a\n\n\n\nb\n \t\n\n c\n\nd')).toBe('a\n\nb\n\n c\n\nd');
  });
});

describe('chunk', () => {
  it('gives no chunk for empty or whitespace-only text', () => {
    expect(chunk('')).toEqual({ chunks: [], truncated: false });
    expect(chunk(' \n\t\r\n \u0000 ')).toEqual({ chunks: [], truncated: false });
  });

  it('keeps a text at or under the target as one chunk', () => {
    const text = 'x'.repeat(CHUNK_TARGET_CHARS);
    expect(chunk(text)).toEqual({ chunks: [text], truncated: false });
    expect(chunk('  short note\n')).toEqual({ chunks: ['short note'], truncated: false });
  });

  it('splits long prose into bounded chunks that overlap their neighbours', () => {
    const { chunks, truncated } = chunk(prose(400));
    expect(truncated).toBe(false);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(CHUNK_TARGET_CHARS);
    for (let i = 1; i < chunks.length; i++) {
      const shared = sharedEdge(chunks[i - 1]!, chunks[i]!);
      expect(shared).toBeGreaterThan(CHUNK_OVERLAP_CHARS / 2);
      expect(shared).toBeLessThanOrEqual(CHUNK_OVERLAP_CHARS);
    }
  });

  it('ends chunks on sentence ends when the text has them', () => {
    for (const c of chunk(prose(400)).chunks.slice(0, -1)) expect(c).toMatch(/\.$/);
  });

  it('prefers paragraph breaks', () => {
    const para = prose(12);
    const { chunks } = chunk(Array.from({ length: 6 }, () => para).join('\n\n'));
    expect(chunks.slice(0, -1).every((c) => c.endsWith(para.slice(-20)))).toBe(true);
  });

  it('cuts a text without whitespace at most CHUNK_MAX_CHARS long', () => {
    const { chunks } = chunk('a'.repeat(10_000));
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(CHUNK_MAX_CHARS);
    expect(chunks.join('').length).toBeGreaterThanOrEqual(10_000);
  });

  it('runs a word past the target on to the next whitespace, within CHUNK_MAX_CHARS', () => {
    const word = 'w'.repeat(CHUNK_TARGET_CHARS + 500);
    const { chunks } = chunk(`${word} tail ${'z '.repeat(CHUNK_TARGET_CHARS)}`);
    expect(chunks[0]).toBe(word);
  });

  it('never splits a surrogate pair', () => {
    for (const text of ['\u{1F600}'.repeat(3_000), `x${'\u{1F600}'.repeat(3_000)}`]) {
      for (const c of chunk(text).chunks) {
        expect(c).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
        expect(wellFormed(c)).toBe(true);
      }
    }
  });

  it('drops text beyond MAX_CHUNKS_PER_SOURCE chunks and says so', () => {
    const result = chunk('word '.repeat((CHUNK_TARGET_CHARS * MAX_CHUNKS_PER_SOURCE) / 4));
    expect(result.chunks).toHaveLength(MAX_CHUNKS_PER_SOURCE);
    expect(result.truncated).toBe(true);
  });

  it('is repeatable: the same input gives the same chunks', () => {
    const text = `${prose(300)}\n\n\r\n${'\u{1F600} '.repeat(800)}`;
    expect(chunk(text)).toEqual(chunk(text));
  });
});

describe('sourceVersion', () => {
  it('is the SHA-256 hex of the parts and repeatable', () => {
    const v = sourceVersion(['a', String(CHUNKER_VERSION)]);
    expect(v).toMatch(/^[0-9a-f]{64}$/);
    expect(sourceVersion(['a', String(CHUNKER_VERSION)])).toBe(v);
  });

  it('keeps the parts apart', () => {
    const versions = [['ab', 'c'], ['a', 'bc'], ['abc'], ['abc', ''], ['', 'abc'], ['1:a'], []];
    const hashes = new Set(versions.map(sourceVersion));
    expect(hashes.size).toBe(versions.length);
  });

  it('changes with any part', () => {
    expect(sourceVersion(['doc', 'trusted'])).not.toBe(sourceVersion(['doc', 'tainted']));
  });
});
