import { readFileSync } from 'node:fs';
import {
  ENGINEERING_SKILL_KEYS,
  RESERVED_SKILL_KEYS,
  SKILL_KEY_PATTERN,
  SKILL_NAME_MAX,
} from '@magnet/api-contract/skills';
import { describe, expect, it } from 'vitest';

/** The text of one migration file. */
function migrationSql(file: string): string {
  return readFileSync(new URL(`../../../db/migrations/${file}`, import.meta.url), 'utf8');
}

const ENGINEERING_SQL = migrationSql('0254_engineering_skill_keys.sql');
const TESTING_SQL = migrationSql('0257_testing_skill_keys.sql');
const COMPUTER_USE_SQL = migrationSql('0338_computer_use_safety_key.sql');
const TESTING_KEYS = ENGINEERING_SKILL_KEYS.slice(19);
const COMPUTER_USE_KEY = 'computer-use-safety';

/** The quoted keys inside the one list of `sql` that `pattern` captures. */
function quotedKeys(sql: string, pattern: RegExp): string[] {
  const list = pattern.exec(sql)?.[1] ?? '';
  return [...list.matchAll(/'([^']*)'/g)].map((match) => match[1] ?? '');
}

describe('engineering skill keys (0254)', () => {
  it('constrains built-in rows to the reserved keys before the testing keys, each once', () => {
    const keys = quotedKeys(ENGINEERING_SQL, /key IN \(([^)]*)\)/);
    const testing = new Set<string>(TESTING_KEYS);
    const reserved = RESERVED_SKILL_KEYS.filter(
      (key) => !testing.has(key) && key !== COMPUTER_USE_KEY,
    );

    expect([...keys].sort()).toEqual([...reserved].sort());
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('renames clashes of exactly the first nineteen engineering keys, in list order', () => {
    expect(quotedKeys(ENGINEERING_SQL, /ARRAY\[([^\]]*)\]/)).toEqual([
      ...ENGINEERING_SKILL_KEYS.slice(0, 19),
    ]);
  });

  it.each(ENGINEERING_SKILL_KEYS)('leaves %s room for a valid renamed key', (key) => {
    expect(key).toMatch(SKILL_KEY_PATTERN);
    expect(`${key}-custom-2`.length).toBeLessThanOrEqual(SKILL_NAME_MAX);
  });
});

describe('testing skill keys (0257)', () => {
  it('are the last three engineering keys', () => {
    expect([...TESTING_KEYS]).toEqual([
      'test-selection',
      'test-levels',
      'tests-when-behaviour-changes',
    ]);
  });

  it('constrains built-in rows to exactly the reserved keys, each once', () => {
    const keys = quotedKeys(TESTING_SQL, /key IN \(([^)]*)\)/);
    const reserved = RESERVED_SKILL_KEYS.filter((key) => key !== COMPUTER_USE_KEY);

    expect([...keys].sort()).toEqual([...reserved].sort());
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('renames clashes of exactly the testing keys, in list order', () => {
    expect(quotedKeys(TESTING_SQL, /ARRAY\[([^\]]*)\]/)).toEqual([...TESTING_KEYS]);
  });
});

describe('computer-use-safety key (0338)', () => {
  it('constrains built-in rows to exactly the reserved keys, each once', () => {
    const keys = quotedKeys(COMPUTER_USE_SQL, /key IN \(([^)]*)\)/);

    expect([...keys].sort()).toEqual([...RESERVED_SKILL_KEYS].sort());
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('renames clashes of exactly that key', () => {
    expect(quotedKeys(COMPUTER_USE_SQL, /ARRAY\[([^\]]*)\]/)).toEqual([COMPUTER_USE_KEY]);
  });

  it('leaves the key room for a valid renamed key', () => {
    expect(COMPUTER_USE_KEY).toMatch(SKILL_KEY_PATTERN);
    expect(`${COMPUTER_USE_KEY}-custom-2`.length).toBeLessThanOrEqual(SKILL_NAME_MAX);
  });
});
