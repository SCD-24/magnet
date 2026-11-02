import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { effectiveGuidance } from './system-guidance.js';

const DEFAULTS = [
  { key: 'a', defaultText: 'default a' },
  { key: 'b', defaultText: 'default b' },
];
const clientWith = (rows: { key: string; text: string }[]): pg.PoolClient =>
  ({ query: () => Promise.resolve({ rows }) }) as unknown as pg.PoolClient;

describe('effectiveGuidance', () => {
  it('returns the defaults when the user has no overrides', async () => {
    expect(await effectiveGuidance(clientWith([]), 'u', DEFAULTS)).toEqual([
      { key: 'a', text: 'default a' },
      { key: 'b', text: 'default b' },
    ]);
  });

  it('replaces only overridden sections and ignores unknown keys', async () => {
    const rows = [
      { key: 'b', text: 'mine' },
      { key: 'gone', text: 'stale' },
    ];
    expect(await effectiveGuidance(clientWith(rows), 'u', DEFAULTS)).toEqual([
      { key: 'a', text: 'default a' },
      { key: 'b', text: 'mine' },
    ]);
  });
});
