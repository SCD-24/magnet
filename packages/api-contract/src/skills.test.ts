import { describe, expect, it } from 'vitest';
import {
  BUILTIN_SKILLS,
  BUILTIN_SKILL_KEYS,
  DEV_SKILL_KEYS,
  RESERVED_SKILL_KEYS,
  SKILL_DESCRIPTION_MAX,
  SKILL_INSTRUCTIONS_MAX,
  SKILL_KEY_PATTERN,
  isReservedSkillKey,
  skillRequirementKey,
} from './skills.js';
import { DEV_TEXT_KEYS } from './builtin-skills/dev-skill.js';

const BUILTIN_COUNT = 11;
const GENERAL_COUNT = 5;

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

  it('keeps the first five built-ins on by default with no requirements', () => {
    for (const skill of BUILTIN_SKILLS.slice(0, GENERAL_COUNT)) {
      expect(skill.optIn).toBe(false);
      expect(skill.requires).toEqual([]);
    }
  });

  it('makes every development-workflow built-in opt-in with requirements', () => {
    const devKeys: readonly string[] = DEV_SKILL_KEYS;
    const dev = BUILTIN_SKILLS.filter((s) => devKeys.includes(s.key));
    expect(dev).toHaveLength(BUILTIN_COUNT - GENERAL_COUNT);
    for (const skill of dev) {
      expect(skill.optIn).toBe(true);
      expect(skill.requires.length).toBeGreaterThan(0);
    }
  });
});

describe('RESERVED_SKILL_KEYS', () => {
  it('equals the sixteen keys of the 0175 CHECK, in order', () => {
    expect([...RESERVED_SKILL_KEYS]).toEqual([
      'install-non-debian-app',
      'share-screenshot-or-file',
      'web-research',
      'report-from-files',
      'check-before-done',
      'dev-workflow',
      'dev-after-pr',
      'dev-setup',
      'dev-map',
      'dev-plan',
      'dev-implement',
      'dev-tests',
      'dev-review',
      'dev-debug',
      'dev-standards',
      'dev-test-health',
    ]);
  });

  it('has unique keys of a valid shape', () => {
    expect(new Set(RESERVED_SKILL_KEYS).size).toBe(RESERVED_SKILL_KEYS.length);
    for (const key of RESERVED_SKILL_KEYS) expect(key).toMatch(SKILL_KEY_PATTERN);
  });

  it('makes exactly the dev keys with a text built-ins', () => {
    const builtins: readonly string[] = BUILTIN_SKILL_KEYS;
    const withText: readonly string[] = DEV_TEXT_KEYS;
    expect(DEV_SKILL_KEYS.filter((key) => builtins.includes(key))).toEqual([...withText]);
    expect(DEV_SKILL_KEYS.filter((key) => !builtins.includes(key))).toEqual([
      'dev-after-pr',
      'dev-tests',
      'dev-debug',
      'dev-standards',
      'dev-test-health',
    ]);
  });

  it('tells reserved keys from custom ones', () => {
    expect(isReservedSkillKey('web-research')).toBe(true);
    expect(isReservedSkillKey('dev-review')).toBe(true);
    expect(isReservedSkillKey('code-review')).toBe(false);
  });
});

describe('skillRequirementKey', () => {
  it('joins the tool id and action with a colon', () => {
    expect(skillRequirementKey('files', 'grep')).toBe('files:grep');
  });
});
