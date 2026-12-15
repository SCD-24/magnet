import { describe, expect, it } from 'vitest';
import {
  BUILTIN_SKILLS,
  BUILTIN_SKILL_KEYS,
  DEV_SKILL_KEYS,
  ENGINEERING_SKILL_KEYS,
  NATIVE_DEVELOPMENT_SKILL_KEYS,
  RESERVED_SKILL_KEYS,
  SKILL_DESCRIPTION_MAX,
  SKILL_INSTRUCTIONS_MAX,
  SKILL_KEY_PATTERN,
  SkillBody,
  isReservedSkillKey,
  skillRequirementKey,
} from './skills.js';
import { DEV_TEXT_KEYS } from './builtin-skills/dev-skill.js';
import { SkillProposalAccept } from './skill-proposals.js';

const BUILTIN_COUNT = 41;
const GENERAL_COUNT = 6;
const ENGINEERING_COUNT = 22;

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

  it('keeps the first six built-ins on by default with no requirements', () => {
    for (const skill of BUILTIN_SKILLS.slice(0, GENERAL_COUNT)) {
      expect(skill.optIn).toBe(false);
      expect(skill.requires).toEqual([]);
    }
  });

  it('puts computer-use-safety after the first six, on by default, asking for the computer tools it names', () => {
    const skill = BUILTIN_SKILLS[GENERAL_COUNT];
    expect(skill?.key).toBe('computer-use-safety');
    expect(skill?.optIn).toBe(false);
    expect(skill?.requires).toEqual(['computer:ui_tree', 'computer:click', 'computer:screenshot']);
  });

  it('makes every development-workflow built-in opt-in with requirements', () => {
    const devKeys: readonly string[] = DEV_SKILL_KEYS;
    const dev = BUILTIN_SKILLS.filter((s) => devKeys.includes(s.key));
    expect(dev).toHaveLength(DEV_SKILL_KEYS.length);
    for (const skill of dev) {
      expect(skill.optIn).toBe(true);
      expect(skill.requires.length).toBeGreaterThan(0);
    }
  });

  it('ends with the engineering skills, in key order, opt-in with no requirements', () => {
    const engineering = BUILTIN_SKILLS.slice(-ENGINEERING_COUNT);
    expect(engineering.map((s) => s.key)).toEqual([...ENGINEERING_SKILL_KEYS]);
    for (const skill of engineering) {
      expect(skill.optIn).toBe(true);
      expect(skill.requires).toEqual([]);
    }
  });
});

describe('RESERVED_SKILL_KEYS', () => {
  it('equals the forty-one reserved keys, in order', () => {
    expect([...RESERVED_SKILL_KEYS]).toEqual([
      'install-non-debian-app',
      'share-screenshot-or-file',
      'web-research',
      'report-from-files',
      'check-before-done',
      'web-reach',
      'computer-use-safety',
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
      'dev-frontend-design',
      'test-builders',
      'adapters-for-unowned-classes',
      'composite-services',
      'decorators',
      'composition-root',
      'fakes',
      'strategy',
      'resilience',
      'repository-and-unit-of-work',
      'idempotency-and-outbox',
      'expand-contract-migrations',
      'optimistic-concurrency',
      'caching-strategy',
      'state-machines',
      'value-objects',
      'module-boundaries',
      'api-compatibility',
      'observability',
      'architecture-decision-records',
      'test-selection',
      'test-levels',
      'tests-when-behaviour-changes',
    ]);
  });

  it('hides the dev and engineering keys while native development is off', () => {
    expect([...NATIVE_DEVELOPMENT_SKILL_KEYS]).toEqual([
      ...DEV_SKILL_KEYS,
      ...ENGINEERING_SKILL_KEYS,
    ]);
  });

  it('has unique keys of a valid shape', () => {
    expect(new Set(RESERVED_SKILL_KEYS).size).toBe(RESERVED_SKILL_KEYS.length);
    for (const key of RESERVED_SKILL_KEYS) expect(key).toMatch(SKILL_KEY_PATTERN);
  });

  it('makes every dev key a built-in', () => {
    const builtins: readonly string[] = BUILTIN_SKILL_KEYS;
    const withText: readonly string[] = DEV_TEXT_KEYS;
    expect(DEV_SKILL_KEYS.filter((key) => builtins.includes(key))).toEqual([...DEV_SKILL_KEYS]);
    expect([...withText].sort()).toEqual([...DEV_SKILL_KEYS].sort());
  });

  it('tells reserved keys from custom ones', () => {
    expect(isReservedSkillKey('web-research')).toBe(true);
    expect(isReservedSkillKey('dev-review')).toBe(true);
    expect(isReservedSkillKey('strategy')).toBe(true);
    expect(isReservedSkillKey('fakes')).toBe(true);
    expect(isReservedSkillKey('code-review')).toBe(false);
  });
});

describe('SKILL_DESCRIPTION_MAX', () => {
  const texts = (length: number) => ({
    name: 'Code review',
    description: 'd'.repeat(length),
    instructions: 'Review it.',
  });

  it('is 500', () => {
    expect(SKILL_DESCRIPTION_MAX).toBe(500);
  });

  it.each([
    ['SkillBody', SkillBody],
    ['SkillProposalAccept', SkillProposalAccept],
  ])('lets %s take a 500-character description and no longer', (_, schema) => {
    expect(schema.safeParse(texts(500)).success).toBe(true);
    expect(schema.safeParse(texts(501)).success).toBe(false);
  });
});

describe('skillRequirementKey', () => {
  it('joins the tool id and action with a colon', () => {
    expect(skillRequirementKey('files', 'grep')).toBe('files:grep');
  });
});
