import { describe, expect, it } from 'vitest';

import { type BuiltinSkill, builtinSkill } from '../skills.js';
import { namedActions, skillFacts, unknownTokenProblems } from './consistency.js';

/** The general built-in skills. */
const GENERAL_KEYS = [
  'install-non-debian-app',
  'share-screenshot-or-file',
  'web-research',
  'report-from-files',
  'check-before-done',
  'web-reach',
];

/** Tool ids and action names that are not names the model sees. */
const BARE_NAMES = [
  'web_search',
  'web_fetch',
  'start_program',
  'install_packages',
  'read_page',
  'resolve_link',
  'linkedin_jobs',
];

/** The built-in skill with a key; fails the test when there is none. */
function general(key: string): BuiltinSkill {
  const skill = builtinSkill(key);
  if (skill === undefined) throw new Error(`no built-in skill '${key}'`);
  return skill;
}

/** The description and instructions of one general skill. */
function textOf(key: string): string {
  const skill = general(key);
  return `${skill.description}\n${skill.instructions}`;
}

describe('general built-in skills', () => {
  it.each(GENERAL_KEYS)('names only first-party tool actions in %s', (key) => {
    expect(unknownTokenProblems(textOf(key), skillFacts().tools)).toEqual([]);
  });

  it.each(GENERAL_KEYS)('uses no bare tool or action name in %s', (key) => {
    const text = textOf(key);
    for (const name of BARE_NAMES) {
      expect(text).not.toMatch(new RegExp(`(?<![a-z_])${name}(?![a-z_])`));
    }
  });

  it('names search and fetch in web-research', () => {
    expect(namedActions(textOf('web-research'))).toEqual(['web_fetch:fetch', 'web_search:search']);
  });

  it('names the action of every tool web-reach sends the agent to', () => {
    expect(namedActions(textOf('web-reach'))).toEqual(
      expect.arrayContaining([
        'computer:read_page',
        'computer:exec',
        'resolve_link:resolve',
        'linkedin_jobs:search',
        'linkedin_jobs:read',
      ]),
    );
  });
});
