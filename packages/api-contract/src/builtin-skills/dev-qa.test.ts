import { describe, expect, it } from 'vitest';

import { SKILL_TEXT_MAX, skillFacts, skillProblems } from './consistency.js';
import { DEV_DEBUG } from './dev-debug.js';
import type { DevSkill } from './dev-skill.js';
import { DEV_TESTS } from './dev-tests.js';

const facts = skillFacts();

const cases: { skill: DevSkill; requires: string[]; words: string[] }[] = [
  {
    skill: DEV_TESTS,
    requires: [
      'files:read',
      'files:write',
      'files:edit',
      'files:grep',
      'files:glob',
      'computer:exec',
      'plan:show',
    ],
    words: [
      '`devflow tests-for <file>`',
      '`devflow tests-for --orphans`',
      '`devflow test-dups`',
      '`devflow impact <file>`',
      '`devflow find <name>`',
      '`settings.test_first`',
      '`standards.groups.testing`',
      '`standards.notes.testing`',
      '`safe: true`',
    ],
  },
  {
    skill: DEV_DEBUG,
    requires: [
      'files:read',
      'files:write',
      'files:edit',
      'files:grep',
      'files:glob',
      'computer:exec',
      'computer:program_logs',
    ],
    words: [
      'computer__program_logs',
      'computer__exec',
      '`devflow git -- log`',
      '`devflow git -- ',
      'bisect',
    ],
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
  it('names its commands and settings', () => {
    for (const word of words) expect(skill.instructions).toContain(word);
  });
});

describe('wording', () => {
  it('dev-debug writes the test and the fix with files__write and files__edit', () => {
    expect(DEV_DEBUG.instructions).toContain('files__write');
    expect(DEV_DEBUG.instructions).toContain('files__edit');
  });
  it('dev-debug ends a bisect with a reset and checks the branch before the test or fix', () => {
    const text = DEV_DEBUG.instructions.replace(/\s+/g, ' ');
    expect(text).toContain('end every bisect with `devflow git -- bisect reset`');
    expect(text).toContain('`devflow git -- rev-parse --abbrev-ref HEAD`');
    expect(text).toContain('Never commit on a detached HEAD.');
  });
  it('dev-tests holds the sentence on a skip marker and on naming each deleted test', () => {
    expect(DEV_TESTS.instructions).toContain(
      'If you still add a skip marker, the user must acknowledge it at the ship gate, unless ' +
        'the user switched that clause off.',
    );
    expect(DEV_TESTS.instructions).toContain('Every deleted test is named in the result');
  });
  it('dev-tests says --orphans lists test files whose subject module is gone', () => {
    expect(DEV_TESTS.instructions).toContain(
      '`devflow tests-for --orphans` lists test files whose subject module is gone.',
    );
    expect(DEV_TESTS.instructions).not.toContain('cover nothing');
  });
  it('dev-tests description names the testing skills within 300 characters', () => {
    expect(DEV_TESTS.description).toContain('test-selection');
    expect(DEV_TESTS.description).toContain('test-levels');
    expect(DEV_TESTS.description).toContain('tests-when-behaviour-changes');
    expect(DEV_TESTS.description.length).toBeLessThanOrEqual(300);
  });
  it('dev-tests routes to the testing skills and replaces mocks with fakes', () => {
    const text = DEV_TESTS.instructions.replace(/\s+/g, ' ');
    for (const phrase of [
      'When you hold the skill test-levels',
      'a fake of an interface the project owns',
      'cannot be an approved check',
      'A quarantine is a skip marker',
      'A test may be deleted only after that decision',
      'standards.groups.testing.min_coverage_percent',
      'name the one to keep and the one to remove',
    ]) {
      expect(text).toContain(phrase);
    }
    expect(text).not.toContain('Mock the boundary');
    expect(text).not.toContain('a stub at the boundary');
  });
  it('dev-debug calls a retry or a timeout a design choice', () => {
    const text = DEV_DEBUG.instructions.replace(/\s+/g, ' ');
    expect(text).toContain('the skill resilience has it when you hold it');
  });
});
