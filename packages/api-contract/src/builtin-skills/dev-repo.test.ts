import { describe, expect, it } from 'vitest';

import { skillFacts, skillProblems } from './consistency.js';
import { DEV_MAP } from './dev-map.js';
import { DEV_SETUP } from './dev-setup.js';

const facts = skillFacts();

const cases = [
  {
    skill: DEV_SETUP,
    requires: ['computer:exec', 'computer:run_job', 'computer:program_logs', 'computer:wake_when'],
  },
  { skill: DEV_MAP, requires: ['computer:exec', 'plan:map'] },
];

describe('dev-setup checks pointer', () => {
  it('leaves proposing checks to the lead and names no plan action for it', () => {
    expect(DEV_SETUP.instructions).toContain('dev-workflow');
    expect(DEV_SETUP.instructions).not.toContain('plan__checks');
  });
});

describe.each(cases)('$skill.key', ({ skill, requires }) => {
  it('agrees with what exists', () => {
    expect(skillProblems(skill, facts)).toEqual([]);
  });
  it('requires exactly its fixed actions and is opt-in', () => {
    expect([...skill.requires]).toEqual(requires);
    expect(skill.optIn).toBe(true);
  });
  it('has a text of at least 3,000 characters', () => {
    expect(skill.instructions.length).toBeGreaterThanOrEqual(3_000);
  });
});
