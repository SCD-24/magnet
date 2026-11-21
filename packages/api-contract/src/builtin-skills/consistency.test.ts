import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { FIRST_PARTY_TOOL_SEEDS } from '../first-party-tools.js';
import { DEV_STANDARDS, STANDARD_GROUPS } from '../dev-standards.js';
import { DEV_SKILL_KEYS } from '../skills.js';
import {
  OUTSIDE_NAME_HASHES,
  SKILL_TEXT_MAX,
  commandSpans,
  missingSkillTexts,
  namedActions,
  outsideNameProblems,
  skillFacts,
  skillProblems,
} from './consistency.js';
import { DEV_TEXT_KEYS, type DevSkill } from './dev-skill.js';
import { DEVFLOW_COMMANDS } from './devflow-commands.js';
import { DEV_BUILTIN_SKILLS } from './index.js';

const facts = skillFacts();

const ok: DevSkill = {
  key: 'dev-plan',
  name: 'dev-plan',
  description: 'Use when a change needs a plan.',
  instructions: 'Read the file with files__read.\nThen run `devflow map --check`.',
  optIn: false,
  requires: ['files:read'],
};

/** The problems of `ok` with some fields replaced. */
function problems(patch: Partial<DevSkill>): string[] {
  return skillProblems({ ...ok, ...patch }, facts);
}

/** devflow's `COMMANDS`, read from its source as string literals. */
function devflowCommands(): string[] {
  const file = new URL('../../../../crates/devflow/src/cli.rs', import.meta.url);
  const src = readFileSync(file, 'utf8');
  const list = /pub const COMMANDS: &\[&str\] = &\[([^\]]*)\]/.exec(src)?.[1] ?? '';
  return [...list.matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? '');
}

describe('DEVFLOW_COMMANDS', () => {
  it('equals COMMANDS of crates/devflow/src/cli.rs', () => {
    const commands = devflowCommands();
    expect(commands.length).toBeGreaterThan(0);
    expect([...DEVFLOW_COMMANDS]).toEqual(commands);
  });
});

describe('skillFacts', () => {
  it('keeps every DEV_TEXT_KEYS entry one of DEV_SKILL_KEYS', () => {
    for (const key of DEV_TEXT_KEYS) expect(DEV_SKILL_KEYS).toContain(key);
  });
  it('knows all eleven skill keys and has no plan action off', () => {
    expect(facts.skillKeys).toEqual([...DEV_SKILL_KEYS]);
    expect(facts.skillKeys).toHaveLength(11);
    expect(facts.planActionsOff).toEqual([]);
    expect(facts.outsideNameHashes).toBe(OUTSIDE_NAME_HASHES);
  });
  it('has no two seeds sharing both name and action', () => {
    const pairs = facts.tools.flatMap((t) => t.actions.map((a) => `${t.name}__${a}`));
    expect(new Set(pairs).size).toBe(pairs.length);
    expect(facts.tools.length).toBe(FIRST_PARTY_TOOL_SEEDS.length);
  });
});

describe('namedActions', () => {
  it('maps by seed name and picks the seed by action', () => {
    expect(namedActions('web__search then web__fetch, web__search again')).toEqual([
      'web_fetch:fetch',
      'web_search:search',
    ]);
  });
  it('skips a token named by seed id', () => {
    expect(namedActions('web_search__search')).toEqual([]);
  });
});

describe('skillProblems', () => {
  it('reports nothing for a consistent skill', () => {
    expect(skillProblems(ok, facts)).toEqual([]);
  });
  it('reports a token that is not an action of a first-party tool', () => {
    expect(problems({ instructions: 'Use files__reed.' })).toContain(
      "'files__reed' is not an action of a first-party tool.",
    );
    expect(problems({ instructions: 'Use web_search__search.', requires: [] })).toEqual([
      "'web_search__search' is not an action of a first-party tool.",
    ]);
  });
  it('names what requires is missing and what it has extra', () => {
    const p = problems({ requires: ['files:read', 'plan:show'] });
    expect(p).toEqual(['requires has entries the text never names: plan:show.']);
    expect(problems({ requires: [] })).toEqual(['requires is missing: files:read.']);
  });
  it('reports a repeated requires entry', () => {
    expect(problems({ requires: ['files:read', 'files:read'] })).toEqual([
      "requires lists 'files:read' more than once.",
    ]);
  });
  it('reports a plan action that is not on', () => {
    const off = { ...facts, planActionsOff: ['checks'] };
    const skill = { ...ok, instructions: 'Run plan__checks.', requires: ['plan:checks'] };
    expect(skillProblems(skill, off)).toEqual(["Plan action 'checks' is named but is not on."]);
    expect(skillProblems(skill, facts)).toEqual([]);
  });
  it('reports an unknown devflow command', () => {
    expect(problems({ instructions: 'Run files__read and devflow mapp.' })).toEqual([
      "'devflow mapp' is not a devflow command.",
    ]);
  });
  it('allows a text to name any of the eleven skill keys', () => {
    for (const key of ['dev-tests', 'dev-after-pr', 'dev-plan']) {
      expect(problems({ instructions: `files__read, then ${key}.` })).toEqual([]);
    }
  });
  it('reports a name that differs from the key', () => {
    expect(problems({ name: 'Dev plan' })).toEqual([
      "name 'Dev plan' differs from key 'dev-plan'.",
    ]);
  });
  it('reports instructions too long or empty and a description too long or empty', () => {
    const long = `files__read ${'x'.repeat(SKILL_TEXT_MAX - 11)}`;
    expect(long.length).toBe(15_001);
    expect(problems({ instructions: long })).toEqual([
      'instructions is 15001 characters, over 15000.',
    ]);
    expect(problems({ instructions: '', requires: [] })).toEqual(['instructions is empty.']);
    expect(problems({ description: '' })).toEqual(['description is empty.']);
    expect(problems({ description: 'd'.repeat(301) })).toEqual([
      'description is 301 characters, over 300.',
    ]);
  });
  it('reports a blank line at the start or end of the instructions', () => {
    expect(problems({ instructions: '  \nfiles__read\n' })).toEqual([
      'instructions start with a blank line.',
      'instructions end with a blank line.',
    ]);
  });
});

describe('outsideNameProblems', () => {
  it('reports a word whose digest is listed, showing the word', () => {
    const digest = createHash('sha256').update('zzqx').digest('hex');
    const own = { ...facts, outsideNameHashes: [digest] };
    expect(outsideNameProblems('Try ZZQX-tool now.', own.outsideNameHashes)).toEqual([
      "'zzqx' names an outside product.",
    ]);
    expect(skillProblems({ ...ok, description: 'Not zzqx.' }, own)).toEqual([
      "'zzqx' names an outside product.",
    ]);
    expect(outsideNameProblems('zzqxy', own.outsideNameHashes)).toEqual([]);
  });
});

describe('missingSkillTexts', () => {
  const naming = { ...ok, instructions: 'files__read, then dev-tests.' };
  it('reports a named key whose file is not listed, and nothing when it is', () => {
    expect(missingSkillTexts(naming, ['dev-plan.ts'])).toEqual([
      "Skill 'dev-tests' has no text file dev-tests.ts.",
    ]);
    expect(missingSkillTexts(naming, ['dev-tests.ts'])).toEqual([]);
  });
  it('does not treat a made-up key as a skill key', () => {
    const made = { ...ok, instructions: 'then dev-nope and dev-tests-extra.' };
    expect(missingSkillTexts(made, [])).toEqual([]);
  });
});

describe('settings and standards in a text', () => {
  const standardKey = Object.keys(DEV_STANDARDS.coding)[0] ?? '';
  const group = STANDARD_GROUPS[1].id;
  it('accepts a setting that is on and reports one that is not a key', () => {
    const on = facts.settingsOn[0] ?? '';
    expect(
      problems({ instructions: `Read settings.${on} and settings.nope.`, requires: [] }),
    ).toEqual(['unknown setting nope']);
  });
  it('accepts catalogue names and reports the rest', () => {
    const text = [
      `standards.groups.coding.${standardKey}`,
      'standards.rules',
      `standards.notes.${group}`,
      'standards.groups.nope',
      'standards.groups.coding.nope',
      'standards.notes.nope',
      'standards.nope',
      'the file .magnet/standards.json',
    ].join('\n');
    expect(problems({ instructions: text, requires: [] })).toEqual([
      'unknown standard groups.nope',
      'unknown standard groups.coding.nope',
      'unknown standard notes.nope',
      'unknown standard nope',
    ]);
  });
});

describe('code spans', () => {
  const notCommands = [
    '`plan__show`',
    '`settings.follow_up`',
    '`safe: true`',
    '`preload_skills: true`',
    '`{base}`',
    '`.magnet/standards.json`',
    '`git`',
    "`devflow standards check <file>... --rules '<json>'`",
    '`--limit <n>`',
    '`--offset <n>`',
    '`--scope <dir>`',
    '`<runner> run <name>`',
    '`<runner> test`',
  ];
  it('classifies the commands and the non-commands', () => {
    for (const span of notCommands) expect(commandSpans(span)).toEqual([]);
    expect(commandSpans('`git status` and `devflow map --check`')).toEqual([
      'git status',
      'devflow map --check',
    ]);
    expect(commandSpans("`printf '%s\\n' <path> <path> >`")).toHaveLength(1);
  });
  it('reports a first word that is not in the image and accepts builtins', () => {
    const p = problems({
      instructions: 'Run `frobnicate now`, `git status`, `cd src`, `echo hi`.',
      requires: [],
    });
    expect(p).toEqual(['command not in the image: frobnicate']);
    expect(problems({ instructions: "Run `printf '%s' x`.", requires: [] })).toEqual([]);
  });
});

describe('the dev skill texts', () => {
  it('pass the whole checker', () => {
    for (const skill of DEV_BUILTIN_SKILLS) expect(skillProblems(skill, facts)).toEqual([]);
  });
});
