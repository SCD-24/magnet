import { describe, expect, it } from 'vitest';
import { parseLimit } from './paging.js';

describe('parseLimit', () => {
  it('defaults to 50, clamps to 200 and refuses a non-positive or non-integer limit', () => {
    expect(parseLimit(null)).toBe(50);
    expect(parseLimit('7')).toBe(7);
    expect(parseLimit('500')).toBe(200);
    for (const bad of ['0', '-1', '1.5', 'x', '']) expect(parseLimit(bad)).toBeUndefined();
  });
});
