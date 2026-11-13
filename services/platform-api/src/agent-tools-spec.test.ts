import { describe, expect, it } from 'vitest';
import { specTools } from './agent-tools.js';

const ABOVE_SAFE_INTEGER = 2 ** 53 + 2;
const HUGE_INTEGER = 1e20;
const FRACTION = 1.5;

const parseVersion = (version: unknown) =>
  specTools.safeParse({ tools: [{ tool_id: 't', version }] });

describe('specTools version', () => {
  it.each([ABOVE_SAFE_INTEGER, HUGE_INTEGER, -1, 0, 3])('accepts the integer %s', (version) => {
    expect(parseVersion(version).success).toBe(true);
  });

  it.each([FRACTION, Number.NaN, Number.POSITIVE_INFINITY, '5'])('rejects %s', (version) => {
    expect(parseVersion(version).success).toBe(false);
  });
});
