import type { BuiltinSkill } from '../skills.js';

/** Keys of the engineering pattern skills, in list order. */
export const ENGINEERING_SKILL_KEYS = [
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
] as const;

/** One of the engineering pattern skill keys. */
export type EngineeringSkillKey = (typeof ENGINEERING_SKILL_KEYS)[number];

/** One engineering pattern skill: a built-in skill whose key is one of {@link ENGINEERING_SKILL_KEYS}. */
export type EngineeringSkill = Omit<BuiltinSkill, 'key'> & { readonly key: EngineeringSkillKey };
