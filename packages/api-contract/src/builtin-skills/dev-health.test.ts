import { describe, expect, it } from 'vitest';

import { SKILL_TEXT_MAX, skillFacts, skillProblems } from './consistency.js';
import { DEV_AFTER_PR } from './dev-after-pr.js';
import type { DevSkill } from './dev-skill.js';
import { DEV_TEST_HEALTH } from './dev-test-health.js';

const facts = skillFacts();

const cases: { skill: DevSkill; requires: string[]; words: string[] }[] = [
  {
    skill: DEV_TEST_HEALTH,
    requires: ['computer:exec', 'plan:show', 'plan:note'],
    words: [
      '`devflow ci-lint`',
      '`devflow test-dups`',
      '`devflow tests-for --orphans`',
      'computer__exec',
      'plan__show',
      'plan__note',
      'over its time budget',
      'passed on the second run (flaky)',
    ],
  },
  {
    skill: DEV_AFTER_PR,
    requires: ['plan:show', 'plan:ship', 'plan:state', 'plan:update', 'computer:exec'],
    words: ['plan__show', 'plan__ship', 'plan__state', 'plan__update', 'computer__exec', '`pr`'],
  },
];

describe.each(cases)('$skill.key', ({ skill, requires, words }) => {
  it('is consistent with what exists', () => {
    expect(skillProblems(skill, facts)).toEqual([]);
  });
  it('requires exactly the fixed actions and is opt-in', () => {
    expect([...skill.requires].sort()).toEqual([...requires].sort());
    expect(skill.optIn).toBe(true);
  });
  it('stays within the size cap', () => {
    expect(skill.instructions.length).toBeLessThanOrEqual(SKILL_TEXT_MAX);
  });
  it('names its commands and actions', () => {
    for (const word of words) expect(skill.instructions).toContain(word);
  });
});

describe('wording', () => {
  it('dev-after-pr never resumes a waiting plan from a follow-up run', () => {
    expect(DEV_AFTER_PR.instructions).toContain('plan_waits_for_user');
    expect(DEV_AFTER_PR.instructions).toContain('A follow-up run never resumes a waiting plan.');
  });
  it('dev-after-pr does not name the skills read action', () => {
    expect(DEV_AFTER_PR.instructions).not.toContain('skills__read');
  });
  it('dev-test-health says orphans are test files whose subject module is gone', () => {
    const text = DEV_TEST_HEALTH.instructions.replace(/\s+/g, ' ');
    expect(text).toContain('orphan test files: test files whose apparent subject module is gone');
    expect(text).not.toContain('source files that no test names');
  });
  it('dev-test-health never retries a flaky test or raises a timeout', () => {
    expect(DEV_TEST_HEALTH.instructions).toContain('Never fix a flaky test by retrying it');
    expect(DEV_TEST_HEALTH.instructions).toContain('Never raise a timeout to hide a slow test');
  });
  it('dev-test-health never speeds a suite up by quarantining tests', () => {
    expect(DEV_TEST_HEALTH.instructions).toContain('deleting, skipping or quarantining tests');
  });
  it('dev-test-health points choosing a test level to test-levels and stays within 300 chars', () => {
    expect(DEV_TEST_HEALTH.description).toContain('test-levels');
    expect(DEV_TEST_HEALTH.description.length).toBeLessThanOrEqual(300);
  });
});
