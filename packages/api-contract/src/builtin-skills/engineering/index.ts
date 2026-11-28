import type { EngineeringSkill } from '../engineering-skill.js';
import { ADAPTERS_FOR_UNOWNED_CLASSES } from './adapters-for-unowned-classes.js';
import { API_COMPATIBILITY } from './api-compatibility.js';
import { ARCHITECTURE_DECISION_RECORDS } from './architecture-decision-records.js';
import { CACHING_STRATEGY } from './caching-strategy.js';
import { COMPOSITE_SERVICES } from './composite-services.js';
import { COMPOSITION_ROOT } from './composition-root.js';
import { DECORATORS } from './decorators.js';
import { EXPAND_CONTRACT_MIGRATIONS } from './expand-contract-migrations.js';
import { FAKES } from './fakes.js';
import { IDEMPOTENCY_AND_OUTBOX } from './idempotency-and-outbox.js';
import { MODULE_BOUNDARIES } from './module-boundaries.js';
import { OBSERVABILITY } from './observability.js';
import { OPTIMISTIC_CONCURRENCY } from './optimistic-concurrency.js';
import { REPOSITORY_AND_UNIT_OF_WORK } from './repository-and-unit-of-work.js';
import { RESILIENCE } from './resilience.js';
import { STATE_MACHINES } from './state-machines.js';
import { STRATEGY } from './strategy.js';
import { TEST_BUILDERS } from './test-builders.js';
import { TEST_LEVELS } from './test-levels.js';
import { TEST_SELECTION } from './test-selection.js';
import { TESTS_WHEN_BEHAVIOUR_CHANGES } from './tests-when-behaviour-changes.js';
import { VALUE_OBJECTS } from './value-objects.js';

/** The engineering pattern built-in skills, in list order. */
export const ENGINEERING_BUILTIN_SKILLS: readonly EngineeringSkill[] = [
  TEST_BUILDERS,
  ADAPTERS_FOR_UNOWNED_CLASSES,
  COMPOSITE_SERVICES,
  DECORATORS,
  COMPOSITION_ROOT,
  FAKES,
  STRATEGY,
  RESILIENCE,
  REPOSITORY_AND_UNIT_OF_WORK,
  IDEMPOTENCY_AND_OUTBOX,
  EXPAND_CONTRACT_MIGRATIONS,
  OPTIMISTIC_CONCURRENCY,
  CACHING_STRATEGY,
  STATE_MACHINES,
  VALUE_OBJECTS,
  MODULE_BOUNDARIES,
  API_COMPATIBILITY,
  OBSERVABILITY,
  ARCHITECTURE_DECISION_RECORDS,
  TEST_SELECTION,
  TEST_LEVELS,
  TESTS_WHEN_BEHAVIOUR_CHANGES,
];
