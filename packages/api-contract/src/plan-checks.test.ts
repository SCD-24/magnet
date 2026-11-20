import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CHECK_BINDING_HELP,
  CHECK_COMMAND_MAX,
  CHECK_DEFAULT_TIMEOUT_S,
  CHECK_ID_PATTERN,
  VERIFY_RUNS_KEPT,
  VERIFY_RUN_STALE_HOURS,
  CHECK_TIMEOUT_SUM_MAX_S,
  isRepoPath,
} from './plan-checks.js';

describe('CHECK_ID_PATTERN', () => {
  it.each([
    ['lint', true],
    ['unit-tests_2', true],
    ['Lint', false],
    ['-lint', false],
    ['a'.repeat(32), true],
    ['a'.repeat(33), false],
  ])('%s -> %s', (id, ok) => {
    expect(CHECK_ID_PATTERN.test(id)).toBe(ok);
  });
});

describe('CHECK_DEFAULT_TIMEOUT_S', () => {
  it('has a default per tier', () => {
    expect(CHECK_DEFAULT_TIMEOUT_S).toEqual({ setup: 900, fast: 600, slow: 3600 });
  });
});

describe('check limits', () => {
  it('command max', () => expect(CHECK_COMMAND_MAX).toBe(1000));
  it('binding help names the unbound case', () => {
    expect(CHECK_BINDING_HELP).toContain('A command that resolves to no script is unbound');
    expect(CHECK_BINDING_HELP).toContain("first command's script");
  });
});

describe('review constants', () => {
  it('sum limit', () => expect(CHECK_TIMEOUT_SUM_MAX_S).toBe(6000));
  it('runs kept', () => expect(VERIFY_RUNS_KEPT).toBe(20));
  it('stale hours', () => expect(VERIFY_RUN_STALE_HOURS).toBe(8));
});

describe('isRepoPath', () => {
  it('accepts a plain path', () => expect(isRepoPath('~/app')).toBe(true));

  it.each(['~/a/../b', '/etc', '~/a b', '~/a:b', '~/a//b', '~/./a', '~/a/', 7, undefined])(
    'refuses %s',
    (value) => expect(isRepoPath(value)).toBe(false),
  );

  it('counts UTF-8 bytes, 1024 including the prefix', () => {
    expect(isRepoPath(`~/${'a'.repeat(1022)}`)).toBe(true);
    expect(isRepoPath(`~/${'a'.repeat(1023)}`)).toBe(false);
    const wide = `~/${'ü'.repeat(600)}`;
    expect(wide.length).toBeLessThan(1024);
    expect(isRepoPath(wide)).toBe(false);
  });

  const vectors = JSON.parse(
    readFileSync(
      new URL('../../runtime-contracts/src/spawn-repo.vectors.json', import.meta.url),
      'utf8',
    ),
  ) as { repo: string; ok: boolean; why: string }[];

  it('agrees with every shared vector', () => {
    expect(vectors.length).toBeGreaterThan(0);
    for (const { repo, ok, why } of vectors) expect(isRepoPath(repo), why).toBe(ok);
  });
});
