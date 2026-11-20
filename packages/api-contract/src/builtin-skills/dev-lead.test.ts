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

describe('parallel-work wording', () => {
  it('dev-workflow names the spawn inputs, the verify refusal and the worktree list', () => {
    for (const word of ['`plan_task`', '`repo`', 'plan_branch_unmerged', '`devflow worktrees`']) {
      expect(DEV_WORKFLOW.instructions).toContain(word);
    }
  });
  it('dev-workflow keeps the review when sub-agents are switched off', () => {
    expect(DEV_WORKFLOW.instructions).not.toContain('there is no review and no sub-agent');
    expect(DEV_WORKFLOW.instructions).toContain('plan__review still starts the reviewer');
  });
  it('dev-plan names shared_files and the overlap refusal', () => {
    expect(DEV_PLAN.instructions).toContain('shared_files');
    expect(DEV_PLAN.instructions).toContain('plan_files_overlap');
  });
});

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
