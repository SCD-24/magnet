import { describe, expect, it } from 'vitest';

import { skillFacts, skillProblems } from './consistency.js';
import { DEV_PLAN } from './dev-plan.js';
import type { DevSkill } from './dev-skill.js';
import { DEV_WORKFLOW } from './dev-workflow.js';

const facts = skillFacts();

const cases: { skill: DevSkill; requires: string[] }[] = [
  {
    skill: DEV_WORKFLOW,
    requires: [
      'plan:show',
      'plan:task',
      'plan:verify',
      'plan:review',
      'plan:finding',
      'plan:ship',
      'plan:state',
      'plan:note',
      'computer:exec',
      'skills:read',
    ],
  },
  {
    skill: DEV_PLAN,
    requires: ['plan:create', 'plan:update', 'plan:show', 'plan:decision', 'computer:exec'],
  },
];

describe.each(cases)('$skill.key', ({ skill, requires }) => {
  it('is consistent with what exists', () => {
    expect(skillProblems(skill, facts)).toEqual([]);
  });
  it('requires exactly the fixed actions and is opt-in', () => {
    expect([...skill.requires].sort()).toEqual([...requires].sort());
    expect(skill.requires).toHaveLength(requires.length);
    expect(skill.optIn).toBe(true);
  });
  it('has a substantial text', () => {
    expect(skill.instructions.length).toBeGreaterThanOrEqual(3000);
  });
});
