import type { BuiltinSkill, DEV_SKILL_KEYS } from '../skills.js';

/** Keys of the development-workflow skills that have a text, in list order. */
export const DEV_TEXT_KEYS = [
  'dev-workflow',
  'dev-setup',
  'dev-map',
  'dev-plan',
  'dev-implement',
  'dev-review',
  'dev-after-pr',
  'dev-tests',
  'dev-debug',
  'dev-standards',
  'dev-test-health',
  'dev-frontend-design',
] as const;

/** One of the development-workflow skill keys, with or without a text. */
export type DevSkillKey = (typeof DEV_SKILL_KEYS)[number];

/** One development-workflow skill: a built-in skill whose key is one of {@link DEV_SKILL_KEYS}. */
export type DevSkill = Omit<BuiltinSkill, 'key'> & { readonly key: DevSkillKey };
