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

describe('dev-setup refused hosts', () => {
  it('names the setting and that added hosts are reached in attended runs only', () => {
    const text = DEV_SETUP.instructions.replace(/\s+/g, ' ');
    expect(text).toContain("Settings, Development, 'Extra package hosts'");
    expect(text).toContain('attended runs only');
    expect(text).toContain('no credentials');
  });
});

describe('dev-map repository copy', () => {
  it('does not write or copy the map into the repository and names no setting', () => {
    const text = DEV_MAP.instructions.replace(/\s+/g, ' ');
    expect(text).toContain('does not write or copy the map file into the repository');
    expect(text).toContain('the lead adds a task for an implementer to write `.magnet/map.json`');
    expect(text).not.toContain('also copy the map');
    expect(text).not.toContain('copy the map file that');
    expect(text).not.toContain('settings.');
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
