import type { BuiltinSkill } from '../skills.js';

/** Keys of the development-workflow skills that have a text, in list order. */
export const DEV_TEXT_KEYS = [
  'dev-workflow',
  'dev-setup',
  'dev-map',
  'dev-plan',
  'dev-implement',
  'dev-review',
] as const;

/** One of {@link DEV_TEXT_KEYS}. */
export type DevSkillKey = (typeof DEV_TEXT_KEYS)[number];

/** One development-workflow skill: a built-in skill whose key is one of {@link DEV_TEXT_KEYS}. */
export type DevSkill = Omit<BuiltinSkill, 'key'> & { readonly key: DevSkillKey };
