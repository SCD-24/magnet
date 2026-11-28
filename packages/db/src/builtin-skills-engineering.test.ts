import { readFileSync } from 'node:fs';
import {
  ENGINEERING_SKILL_KEYS,
  RESERVED_SKILL_KEYS,
  SKILL_KEY_PATTERN,
  SKILL_NAME_MAX,
} from '@magnet/api-contract/skills';
import { describe, expect, it } from 'vitest';

const MIGRATION_SQL = readFileSync(
  new URL('../../../db/migrations/0254_engineering_skill_keys.sql', import.meta.url),
  'utf8',
);

/** The quoted keys inside the one list `pattern` captures. */
function quotedKeys(pattern: RegExp): string[] {
  const list = pattern.exec(MIGRATION_SQL)?.[1] ?? '';
  return [...list.matchAll(/'([^']*)'/g)].map((match) => match[1] ?? '');
}

describe('engineering skill keys (0254)', () => {
  it('constrains built-in rows to exactly the reserved keys, each once', () => {
    const keys = quotedKeys(/key IN \(([^)]*)\)/);

    expect([...keys].sort()).toEqual([...RESERVED_SKILL_KEYS].sort());
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('renames clashes of exactly the engineering keys, in list order', () => {
    expect(quotedKeys(/ARRAY\[([^\]]*)\]/)).toEqual([...ENGINEERING_SKILL_KEYS]);
  });

  it.each(ENGINEERING_SKILL_KEYS)('leaves %s room for a valid renamed key', (key) => {
    expect(key).toMatch(SKILL_KEY_PATTERN);
    expect(`${key}-custom-2`.length).toBeLessThanOrEqual(SKILL_NAME_MAX);
  });
});
