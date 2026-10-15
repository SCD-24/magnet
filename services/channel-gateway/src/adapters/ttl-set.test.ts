import { describe, expect, it } from 'vitest';
import { TtlSet } from './ttl-set.js';

const TTL = 100;

describe('TtlSet', () => {
  it('dedupes live keys, prunes expired keys and caps its size', () => {
    let t = 0;
    const set = new TtlSet(TTL, 2, () => t);
    expect(set.add('a')).toBe(true);
    expect(set.add('a')).toBe(false);
    set.add('b');
    set.add('c');
    expect(set.size).toBe(2);
    t = TTL * 2;
    expect(set.add('c')).toBe(true);
    expect(set.size).toBe(1);
  });

  it('reports status without recording or evicting', () => {
    const set = new TtlSet(TTL, 1, () => 0);
    expect(set.status('a')).toBe('new');
    expect(set.size).toBe(0);
    set.add('a');
    expect(set.status('a')).toBe('seen');
    expect(set.status('b')).toBe('full');
    expect(set.size).toBe(1);
  });
});
