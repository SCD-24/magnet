import { describe, expect, it } from 'vitest';
import { DEFAULT_INSTRUCTIONS, parseSeedArgs } from './seed-agent.js';

describe('parseSeedArgs', () => {
  it('parses with default instructions', () => {
    expect(parseSeedArgs(['--username', 'jane', '--suffix', 'main'])).toEqual({
      username: 'jane',
      suffix: 'main',
      instructions: DEFAULT_INSTRUCTIONS,
    });
  });
  it('accepts custom instructions', () => {
    const a = parseSeedArgs(['--username', 'j', '--suffix', 's', '--instructions', 'hi']);
    expect(a.instructions).toBe('hi');
  });
  it('rejects missing username or suffix', () => {
    expect(() => parseSeedArgs(['--suffix', 's'])).toThrow(/username/);
    expect(() => parseSeedArgs(['--username', 'j'])).toThrow(/suffix/);
  });
  it('rejects bad suffix chars and unknown flags', () => {
    expect(() => parseSeedArgs(['--username', 'j', '--suffix', 'Bad_1'])).toThrow(/suffix/);
    expect(() => parseSeedArgs(['--username', 'j', '--bogus', 'x'])).toThrow(/invalid/);
    expect(() => parseSeedArgs(['--username'])).toThrow(/invalid/);
  });
});
