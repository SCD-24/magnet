import { describe, expect, it } from 'vitest';
import {
  MAX_SHARED_PATH_BYTES,
  MAX_SHARED_PATH_DEPTH,
  MAX_SHARED_SEGMENT_BYTES,
  SharedPathError,
  normalizeSharedPath,
  type SharedPathErrorCode,
} from './shared-path.js';

const codeOf = (input: string): SharedPathErrorCode | undefined => {
  try {
    normalizeSharedPath(input);
  } catch (error) {
    if (error instanceof SharedPathError) return error.code;
    throw error;
  }
  return undefined;
};

describe('normalizeSharedPath', () => {
  it.each(['a', 'docs/report.md', 'a/b/c/d.txt', 'with space/名前.txt', '.hidden', 'a/..b/c...'])(
    'accepts %j unchanged',
    (path) => {
      expect(normalizeSharedPath(path)).toBe(path);
    },
  );

  it('normalises to NFC so composed and decomposed names are the same path', () => {
    const decomposed = 'cafe\u0301/menu.txt';
    const composed = 'caf\u00e9/menu.txt';
    expect(normalizeSharedPath(decomposed)).toBe(composed);
    expect(normalizeSharedPath(composed)).toBe(composed);
  });

  it.each<[string, SharedPathErrorCode]>([
    ['', 'empty'],
    ['/etc/passwd', 'absolute'],
    ['docs/', 'trailing_slash'],
    ['a//b', 'empty_segment'],
    ['a/./b', 'dot_segment'],
    ['a/../b', 'dot_segment'],
    ['..', 'dot_segment'],
    ['.', 'dot_segment'],
    ['a\\b', 'backslash'],
    ['a\u0000b', 'control_character'],
    ['a\nb', 'control_character'],
    ['a\u007fb', 'control_character'],
  ])('rejects %j as %s', (path, code) => {
    expect(codeOf(path)).toBe(code);
  });

  it('limits segment length in bytes, not characters', () => {
    expect(codeOf('a'.repeat(MAX_SHARED_SEGMENT_BYTES))).toBeUndefined();
    expect(codeOf('a'.repeat(MAX_SHARED_SEGMENT_BYTES + 1))).toBe('segment_too_long');
    // 86 three-byte characters = 258 bytes but only 86 characters.
    expect(codeOf('名'.repeat(86))).toBe('segment_too_long');
  });

  it('limits total length and depth', () => {
    const segment = 'a'.repeat(100);
    const nearLimit = Array.from({ length: 9 }, () => segment).join('/');
    expect(codeOf(nearLimit)).toBeUndefined();
    const tooLong = Array.from({ length: 11 }, () => segment).join('/');
    expect(Buffer.byteLength(tooLong)).toBeGreaterThan(MAX_SHARED_PATH_BYTES);
    expect(codeOf(tooLong)).toBe('path_too_long');
    expect(
      codeOf(Array.from({ length: MAX_SHARED_PATH_DEPTH }, () => 'a').join('/')),
    ).toBeUndefined();
    expect(codeOf(Array.from({ length: MAX_SHARED_PATH_DEPTH + 1 }, () => 'a').join('/'))).toBe(
      'too_deep',
    );
  });
});
