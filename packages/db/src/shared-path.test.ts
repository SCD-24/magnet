import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MAX_SHARED_PATH_BYTES,
  MAX_SHARED_PATH_DEPTH,
  MAX_SHARED_SEGMENT_BYTES,
  SharedPathError,
  normalizeSharedPath,
  type SharedPathErrorCode,
} from './shared-path.js';

/** Test vectors shared with services/computer-runtime/src/shared_path.rs (the Rust port). */
interface Vectors {
  limits: { maxPathBytes: number; maxSegmentBytes: number; maxDepth: number };
  accept: { input: string; expected: string }[];
  reject: { input: string; code: SharedPathErrorCode }[];
  built: { segments: [string, number][]; expect: 'ok' | SharedPathErrorCode }[];
}

const vectors = JSON.parse(
  readFileSync(new URL('./shared-path-vectors.json', import.meta.url), 'utf8'),
) as Vectors;

const codeOf = (input: string): SharedPathErrorCode | undefined => {
  try {
    normalizeSharedPath(input);
  } catch (error) {
    if (error instanceof SharedPathError) return error.code;
    throw error;
  }
  return undefined;
};

const build = (segments: [string, number][]): string =>
  segments.map(([unit, count]) => unit.repeat(count)).join('/');

describe('normalizeSharedPath', () => {
  it('uses the limits the shared vectors declare', () => {
    expect(vectors.limits).toEqual({
      maxPathBytes: MAX_SHARED_PATH_BYTES,
      maxSegmentBytes: MAX_SHARED_SEGMENT_BYTES,
      maxDepth: MAX_SHARED_PATH_DEPTH,
    });
  });

  it.each(vectors.accept.map((v) => [v.input, v.expected] as const))(
    'accepts %j as %j (NFC)',
    (input, expected) => {
      expect(normalizeSharedPath(input)).toBe(expected);
    },
  );

  it.each(vectors.reject.map((v) => [v.input, v.code] as const))(
    'rejects %j as %s',
    (input, code) => {
      expect(codeOf(input)).toBe(code);
    },
  );

  it.each(vectors.built.map((v, i) => [i, v] as const))('built vector #%i', (_i, v) => {
    expect(codeOf(build(v.segments))).toBe(v.expect === 'ok' ? undefined : v.expect);
  });

  it('counts the segment limit in bytes, not characters', () => {
    // 86 three-byte characters = 258 bytes but only 86 characters.
    expect(Buffer.byteLength('名'.repeat(86))).toBeGreaterThan(MAX_SHARED_SEGMENT_BYTES);
  });
});
