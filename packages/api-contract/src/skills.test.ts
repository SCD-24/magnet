import { describe, expect, it } from 'vitest';
import {
  BUILTIN_SKILLS,
  BUILTIN_SKILL_KEYS,
  SKILL_DESCRIPTION_MAX,
  SKILL_INSTRUCTIONS_MAX,
  SKILL_KEY_PATTERN,
} from './skills.js';

const BUILTIN_COUNT = 5;

describe('BUILTIN_SKILLS', () => {
  it('lists every built-in skill', () => {
    expect(BUILTIN_SKILLS).toHaveLength(BUILTIN_COUNT);
  });

  it('has unique keys of a valid shape', () => {
    const keys = BUILTIN_SKILLS.map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) expect(key).toMatch(SKILL_KEY_PATTERN);
  });

  it('keeps every text within its limit and names each skill by its key', () => {
    for (const skill of BUILTIN_SKILLS) {
      expect(skill.description.length).toBeLessThanOrEqual(SKILL_DESCRIPTION_MAX);
      expect(skill.instructions.length).toBeLessThanOrEqual(SKILL_INSTRUCTIONS_MAX);
      expect(skill.name).toBe(skill.key);
    }
  });

  it('matches BUILTIN_SKILL_KEYS in order', () => {
    expect(BUILTIN_SKILLS.map((s) => s.key)).toEqual([...BUILTIN_SKILL_KEYS]);
  });
});
