import type { BuiltinSkill, DEV_SKILL_KEYS } from '../skills.js';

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

export type DevSkillKey = (typeof DEV_SKILL_KEYS)[number];

export type DevSkill = Omit<BuiltinSkill, 'key'> & { readonly key: DevSkillKey };
