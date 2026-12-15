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
  'computer-use-safety',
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

  it('sends web-reach to the secrets tool before a GitHub write, and to exec for lists', () => {
    const text = textOf('web-reach');
    expect(namedActions(text)).toEqual(
      expect.arrayContaining(['secrets:list', 'secrets:request', 'computer:exec']),
    );
    expect(text).toMatch(/8000 characters/);
    expect(text).toMatch(/read the item again from the API/);
  });

  it('tells check-before-done to try a direct check before saying it cannot be done', () => {
    const text = textOf('check-before-done');
    expect(text).toMatch(/cheapest direct check/);
    expect(text).toMatch(/cause unknown/);
    expect(text).toMatch(/said when you read it|say\s+when you read it/);
  });

  it('lists in requires of computer-use-safety exactly the actions its text names', () => {
    const skill = general('computer-use-safety');
    expect(namedActions(textOf('computer-use-safety'))).toEqual([...skill.requires].sort());
  });

  it('keeps computer-use-safety to advice and makes no xdotool step mandatory', () => {
    const text = textOf('computer-use-safety');
    expect(text).not.toMatch(/xdotool(?! names)/);
    expect(text).toMatch(/Never answer "no change" by repeating a submit/);
    expect(text).toMatch(/Do not repeat the same input more than once without new evidence/);
    expect(text).toMatch(/not Enter/);
  });

  it('asks report-from-files for the commit SHA and read time of a repository file', () => {
    expect(textOf('report-from-files')).toMatch(/commit SHA/);
  });

  it.each(['share-screenshot-or-file', 'report-from-files', 'web-reach'])(
    'has %s save to the own or room folder, never the root of /shared',
    (key) => {
      const text = textOf(key);
      expect(text).toContain('/shared/agents/<agentId>/');
      expect(text).toContain('/shared/rooms/<roomId>/');
      expect(text).not.toMatch(/\/shared(?!\/(agents|rooms)\/)/);
    },
  );

  it('puts an installed app on PATH through ~/.local/bin', () => {
    expect(textOf('install-non-debian-app')).toMatch(/~\/\.local\/bin/);
  });

  it('limits GitHub writes to what was asked and does not overwrite a linked command', () => {
    const reach = textOf('web-reach');
    expect(reach).toMatch(/a merge asks the user; an unattended run cannot merge/i);
    expect(reach).toMatch(
      /403 use_connector, stop, save the text in your own folder .* and tell the user/,
    );
    // a merge is not a plain write: it must not sit in the list of writes sent with computer__exec
    expect(reach).not.toMatch(/\(create an issue, comment, merge\)/);
    expect(reach).not.toMatch(/comment, merge/);
    const install = textOf('install-non-debian-app');
    expect(install).toMatch(/ln -s </);
    expect(install).not.toMatch(/ln -sf/);
  });
});
