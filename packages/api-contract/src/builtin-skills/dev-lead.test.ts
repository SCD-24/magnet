import { describe, expect, it } from 'vitest';

import { SKILL_TEXT_MAX, skillFacts, skillProblems } from './consistency.js';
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
      'plan:update',
      'plan:note',
      'plan:checks',
      'computer:exec',
      'skills:read',
    ],
  },
  {
    skill: DEV_PLAN,
    requires: ['plan:create', 'plan:update', 'plan:show', 'plan:decision', 'computer:exec'],
  },
];

describe('verify wording', () => {
  it("dev-workflow verifies with repo_path and reads the result as magnet's", () => {
    for (const word of ['repo_path', 'self-run', 'flaky', 'script changed', 'plan__note']) {
      expect(DEV_WORKFLOW.instructions).toContain(word);
    }
    expect(DEV_WORKFLOW.instructions).toContain('needs_user');
  });
  it('dev-workflow says how checks are proposed and what a check may not need', () => {
    for (const word of [
      'plan__checks',
      '`devflow script --',
      '`setup`',
      '`fast`',
      '`slow`',
      'report_path',
      'NO network',
      'no secrets',
      'approves',
      'never weaken',
    ]) {
      expect(DEV_WORKFLOW.instructions).toContain(word);
    }
  });
  it('dev-workflow no longer tells the lead to run the checks itself on every repository', () => {
    expect(DEV_WORKFLOW.instructions).not.toContain('The checks are self-run');
  });
  it('dev-workflow stays under the size cap', () => {
    expect(DEV_WORKFLOW.instructions.length).toBeLessThanOrEqual(SKILL_TEXT_MAX);
  });
});

describe('ship wording', () => {
  it('dev-workflow ships with repo_path and says what the gate asks of the lead', () => {
    const text = DEV_WORKFLOW.instructions;
    expect(text).toMatch(/plan__ship with repo_path/);
    expect(text).toContain('acknowledge');
    expect(text).toContain('never force-push');
    expect(text).toContain('--force-with-lease');
    expect(text).toContain('connector');
    expect(text).toContain('gate_base_stale');
    expect(text).toMatch(/a merge always asks the user/);
    expect(text).toMatch(/unattended run cannot merge/);
  });
  it('dev-workflow says what a refused push means and what the plan branch rules are', () => {
    const text = DEV_WORKFLOW.instructions;
    for (const word of [
      'push_no_plan',
      'push_ref_not_allowed',
      'push_base_branch',
      'push_ref_delete',
      'push_not_gate_commit',
      'push_unreadable',
      'dev_ip_literal',
      'dev_gate_unavailable',
      'IP address',
      'host name',
      'plan_branch_is_base',
      'plan_branch_taken',
      'plan_branch_frozen',
      'over HTTPS only',
      '`use_connector`',
      'use the connector',
      'Never ask a bot to merge',
    ]) {
      expect(text).toContain(word);
    }
  });
  it('dev-workflow says what to do after the pull request', () => {
    const text = DEV_WORKFLOW.instructions;
    expect(text).toContain('report with plan__ship and pr (state and checks)');
    expect(text).toContain('merge the base branch in; never rewrite history');
    expect(text).toContain('a question for the user, not a task');
    expect(text).toContain('plan__update');
    expect(text).toContain('report it and stop');
  });
  it('dev-workflow states what the gate shows and what it does not', () => {
    const text = DEV_WORKFLOW.instructions;
    expect(text).toContain(
      'the gate shows that the approved check commands passed on this commit and that a ' +
        'reviewer magnet started recorded its findings; it does not show that the tests are good',
    );
    expect(text).not.toContain('approved script');
  });
  it('dev-workflow with the ship section stays under the cap and is consistent', () => {
    expect(DEV_WORKFLOW.instructions.length).toBeLessThanOrEqual(SKILL_TEXT_MAX);
    expect(skillProblems(DEV_WORKFLOW, facts)).toEqual([]);
  });
});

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
