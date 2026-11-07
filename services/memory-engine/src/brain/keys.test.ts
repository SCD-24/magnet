import { describe, expect, it } from 'vitest';
import { ladder, levelOf, keyAt, parents } from './keys.js';

const full = { tool: 'shell', program: 'git', subcommand: 'clone', names: ['--depth', 'url'] };

describe('key ladder', () => {
  it('builds keys for every level of a full shape', () => {
    expect(keyAt(full, 'tool')).toBe('shell');
    expect(levelOf(keyAt(full, 'program')!)).toBe('program');
    expect(levelOf(keyAt(full, 'subcommand')!)).toBe('subcommand');
    expect(levelOf(keyAt(full, 'shape')!)).toBe('shape');
  });

  it('orders ladder from shape up to tool', () => {
    expect(ladder(full).map(levelOf)).toEqual(['shape', 'subcommand', 'program', 'tool']);
  });

  it('parents() lists ancestors, nearest first, excluding the key itself', () => {
    const shape = keyAt(full, 'shape')!;
    expect(parents(shape)).toEqual(ladder(full).slice(1));
    expect(parents(keyAt(full, 'tool')!)).toEqual([]);
  });

  it('falls back to tool and shape when program and subcommand are absent', () => {
    const bare = { tool: 'http', names: ['url'] };
    expect(ladder(bare).map(levelOf)).toEqual(['shape', 'tool']);
    expect(keyAt(bare, 'program')).toBeUndefined();
    expect(parents(ladder(bare)[0]!)).toEqual(['http']);
  });

  it('skips subcommand when only a program is known', () => {
    const noSub = { tool: 'shell', program: 'ls', names: ['-l'] };
    expect(ladder(noSub).map(levelOf)).toEqual(['shape', 'program', 'tool']);
  });

  it('gives the same shape key regardless of name order', () => {
    const a = keyAt({ ...full, names: ['b', 'a'] }, 'shape');
    expect(a).toBe(keyAt({ ...full, names: ['a', 'b'] }, 'shape'));
  });

  it('distinguishes programs that share a tool', () => {
    expect(keyAt(full, 'program')).not.toBe(keyAt({ ...full, program: 'npm' }, 'program'));
  });
});
