import { DEV_AFTER_PR } from './dev-after-pr.js';
import { DEV_DEBUG } from './dev-debug.js';
import { DEV_FRONTEND_DESIGN } from './dev-frontend-design.js';
import { DEV_IMPLEMENT } from './dev-implement.js';
import { DEV_MAP } from './dev-map.js';
import { DEV_PLAN } from './dev-plan.js';
import { DEV_REVIEW } from './dev-review.js';
import { DEV_SETUP } from './dev-setup.js';
import type { DevSkill } from './dev-skill.js';
import { DEV_STANDARDS_SKILL } from './dev-standards.js';
import { DEV_TEST_HEALTH } from './dev-test-health.js';
import { DEV_TESTS } from './dev-tests.js';
import { DEV_WORKFLOW } from './dev-workflow.js';

/** The development-workflow built-in skills, in list order. */
export const DEV_BUILTIN_SKILLS: readonly DevSkill[] = [
  DEV_WORKFLOW,
  DEV_SETUP,
  DEV_MAP,
  DEV_PLAN,
  DEV_IMPLEMENT,
  DEV_REVIEW,
  DEV_AFTER_PR,
  DEV_TESTS,
  DEV_DEBUG,
  DEV_STANDARDS_SKILL,
  DEV_TEST_HEALTH,
  DEV_FRONTEND_DESIGN,
];
