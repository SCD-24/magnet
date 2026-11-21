import { describe, expect, it } from 'vitest';

import { skillFacts, skillProblems } from './consistency.js';
import { DEV_FRONTEND_DESIGN } from './dev-frontend-design.js';
import { DEV_BUILTIN_SKILLS } from './index.js';

describe('dev-frontend-design', () => {
  it('is consistent with what exists', () => {
    expect(skillProblems(DEV_FRONTEND_DESIGN, skillFacts())).toEqual([]);
  });

  it('is opt-in and requires exactly the actions its text names', () => {
    expect(DEV_FRONTEND_DESIGN.optIn).toBe(true);
    expect([...DEV_FRONTEND_DESIGN.requires].sort()).toEqual(
      [
        'files:read',
        'files:grep',
        'files:glob',
        'files:write',
        'files:edit',
        'computer:exec',
        'computer:screenshot',
      ].sort(),
    );
  });

  it('tells the agent to look at the page and to say when it did not', () => {
    expect(DEV_FRONTEND_DESIGN.instructions).toContain('not visually verified');
    expect(DEV_FRONTEND_DESIGN.instructions).toContain('computer__screenshot');
  });

  it('is the last development-workflow built-in skill', () => {
    expect(DEV_BUILTIN_SKILLS.at(-1)).toBe(DEV_FRONTEND_DESIGN);
  });
});
