import { describe, expect, it } from 'vitest';

import { skillFacts, skillProblems } from './consistency.js';
import { DEV_IMPLEMENT } from './dev-implement.js';
import { DEV_REVIEW } from './dev-review.js';
import type { DevSkill } from './dev-skill.js';

const facts = skillFacts();

const cases: { skill: DevSkill; requires: string[] }[] = [
  {
    skill: DEV_IMPLEMENT,
    requires: [
      'plan:show',
      'plan:task',
      'files:read',
      'files:write',
      'files:edit',
      'files:grep',
      'files:glob',
      'computer:exec',
    ],
  },
  {
    skill: DEV_REVIEW,
    requires: ['plan:show', 'plan:record_review', 'files:read', 'files:grep', 'computer:exec'],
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

describe('dev-review', () => {
  it("rates findings in the words of the reviewer header's REVIEW_RULES", () => {
    const text = DEV_REVIEW.instructions.replace(/\s+/g, ' ');
    expect(text).toContain(
      'blocking = wrong behaviour, lost data, a security hole or a required behaviour missing;',
    );
    expect(text).toContain('major = should be fixed before shipping;');
    expect(text).toContain('minor = everything else.');
  });
});
