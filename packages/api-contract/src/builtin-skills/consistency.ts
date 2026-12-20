import { createHash } from 'node:crypto';

import { VM_BASE_COMMANDS } from '../agent-environment.js';
import { DEV_SETTINGS } from '../dev-settings.js';
import { DEV_STANDARDS, STANDARD_GROUPS } from '../dev-standards.js';
import { FIRST_PARTY_TOOL_SEEDS } from '../first-party-tools.js';
import { PLAN_ACTIONS } from '../plan.js';
import { DEV_SKILL_KEYS, SKILL_DESCRIPTION_MAX, skillRequirementKey } from '../skills.js';
import type { DevSkill } from './dev-skill.js';
import { DEVFLOW_COMMANDS } from './devflow-commands.js';

export const SKILL_TEXT_MAX = 15_000;

export const OUTSIDE_NAME_HASHES: readonly string[] = [
  'c70eca6b0f88f44d81a41311647e50fda1ac454ec04ffd442b0eb4743a993131',
  '60965168ce762e949600281ba6d01fee136e5b6e8257b1f216f9025ed324474c',
  'c857d09db23e6822e3600bc06ad8d58f92ed62bc8efd81c753f77048662cb97d',
  '57de4cf40144bdf7d00010f2f5557a7d642c2b9705309bfade167dd313e2ca93',
  '3ea125d0bff386e6754b3782b300016fc79a9cf8f8669c0a5c3db64467ddb681',
  '46a4eebd20d881ecfc0ecb54f6d8346524fadb143726d256b1a045303fc67717',
  '3fff4b0aa3c7c452bc39a910058df3809ee94922b09e5e73cdf0fe89014eba70',
  '5d72436256ada53828b51895a94bb8489e9f1ac4fe937a8024ef1594e7045ff6',
  '7d3194f79e645c42e4396dda38be04766810ec6a00d00aced3ffc2a0a1f1a9ef',
  'b225390a8984c8de4206c746772ab5ef2abb0a02bcb043da10f6d41c274d1a02',
];

export interface ToolFacts {
  readonly id: string;
  readonly name: string;
  readonly actions: readonly string[];
}

export interface SkillFacts {
  readonly tools: readonly ToolFacts[];
  readonly planActionsOff: readonly string[];
  readonly devflowCommands: readonly string[];
  readonly skillKeys: readonly string[];
  readonly settingsOn: readonly string[];
  readonly standardKeys: Readonly<Record<string, readonly string[]>>;
  readonly standardGroups: readonly string[];
  readonly imageCommands: readonly string[];
  readonly outsideNameHashes: readonly string[];
}

function seedActions(schema: Record<string, unknown>): string[] {
  const actions = schema['actions'];
  return typeof actions === 'object' && actions !== null ? Object.keys(actions) : [];
}

const SHELL_BUILTINS: readonly string[] = ['printf', 'echo', 'cd', 'test', 'export'];

export function skillFacts(): SkillFacts {
  return {
    tools: FIRST_PARTY_TOOL_SEEDS.map((seed) => ({
      id: seed.id,
      name: seed.name,
      actions: seedActions(seed.schema),
    })),
    planActionsOff: PLAN_ACTIONS.filter((action) => !action.on).map((action) => action.name),
    devflowCommands: DEVFLOW_COMMANDS,
    skillKeys: DEV_SKILL_KEYS,
    settingsOn: Object.values(DEV_SETTINGS)
      .filter((spec) => spec.on)
      .map((spec) => spec.key),
    standardKeys: Object.fromEntries(
      Object.entries(DEV_STANDARDS).map(([group, keys]) => [group, Object.keys(keys)]),
    ),
    standardGroups: STANDARD_GROUPS.map((group) => group.id),
    imageCommands: [...VM_BASE_COMMANDS.map((entry) => entry.command), ...SHELL_BUILTINS],
    outsideNameHashes: OUTSIDE_NAME_HASHES,
  };
}

const SEPARATOR = '__';

function tokens(text: string): string[] {
  return (text.match(/\w+/g) ?? []).filter((word) => {
    const at = word.indexOf(SEPARATOR);
    return at > 0 && at + SEPARATOR.length < word.length;
  });
}

function resolveToken(token: string, tools: readonly ToolFacts[]): string | undefined {
  const at = token.indexOf(SEPARATOR);
  const name = token.slice(0, at);
  const action = token.slice(at + SEPARATOR.length);
  const tool = tools.find((t) => t.name === name && t.actions.includes(action));
  return tool === undefined ? undefined : skillRequirementKey(tool.id, action);
}

export function namedActions(text: string, facts: SkillFacts = skillFacts()): string[] {
  const keys = tokens(text).map((token) => resolveToken(token, facts.tools));
  return [...new Set(keys.filter((key): key is string => key !== undefined))].sort();
}

export function unknownTokenProblems(text: string, tools: readonly ToolFacts[]): string[] {
  const unknown = tokens(text).filter((token) => resolveToken(token, tools) === undefined);
  return [...new Set(unknown)].map((t) => `'${t}' is not an action of a first-party tool.`);
}

export function offPlanActionProblems(named: readonly string[], off: readonly string[]): string[] {
  return off
    .filter((action) => named.includes(skillRequirementKey('plan', action)))
    .map((action) => `Plan action '${action}' is named but is not on.`);
}

export function requiresProblems(requires: readonly string[], named: readonly string[]): string[] {
  const missing = named.filter((key) => !requires.includes(key));
  const extra = [...new Set(requires.filter((key) => !named.includes(key)))];
  const problems: string[] = [];
  if (missing.length > 0) problems.push(`requires is missing: ${missing.join(', ')}.`);
  if (extra.length > 0)
    problems.push(`requires has entries the text never names: ${extra.join(', ')}.`);
  return problems;
}

export function repeatedRequiresProblems(requires: readonly string[]): string[] {
  const repeated = requires.filter((key, i) => requires.indexOf(key) !== i);
  return [...new Set(repeated)].map((key) => `requires lists '${key}' more than once.`);
}

export function devflowProblems(text: string, commands: readonly string[]): string[] {
  const words = [...text.matchAll(/\bdevflow\s+([a-z][a-z-]*)/g)].map((m) => m[1] ?? '');
  const unknown = [...new Set(words.filter((word) => !commands.includes(word)))];
  return unknown.map((word) => `'devflow ${word}' is not a devflow command.`);
}

export function namedSkillKeys(text: string, keys: readonly string[]): string[] {
  return keys.filter((key) => new RegExp(`(?<![a-z0-9-])${key}(?![a-z0-9-])`).test(text));
}

export function missingSkillTexts(skill: DevSkill, textFiles: readonly string[]): string[] {
  const text = `${skill.description}\n${skill.instructions}`;
  return namedSkillKeys(text, DEV_SKILL_KEYS)
    .filter((key) => !textFiles.includes(`${key}.ts`))
    .map((key) => `Skill '${key}' has no text file ${key}.ts.`);
}

export function settingProblems(text: string, on: readonly string[]): string[] {
  const keys = [...text.matchAll(/(?<![\w./-])settings\.(\w+)/g)].map((m) => m[1] ?? '');
  return [...new Set(keys.filter((key) => !on.includes(key)))].map((k) => `unknown setting ${k}`);
}

const BARE_STANDARDS: readonly string[] = ['groups', 'notes', 'rules', 'repo'];

function standardExists(parts: readonly string[], facts: SkillFacts): boolean {
  const [head = '', group, key] = parts;
  if (head === 'groups' && group !== undefined) {
    const keys = facts.standardKeys[group];
    return keys !== undefined && (key === undefined || keys.includes(key));
  }
  if (head === 'notes' && group !== undefined) return facts.standardGroups.includes(group);
  return BARE_STANDARDS.includes(head);
}

export function standardProblems(text: string, facts: SkillFacts): string[] {
  const names = [...text.matchAll(/(?<![\w./-])standards\.(\w+(?:\.\w+){0,2})/g)];
  const unknown = names.map((m) => m[1] ?? '').filter((n) => !standardExists(n.split('.'), facts));
  return [...new Set(unknown)].map((name) => `unknown standard ${name}`);
}

const NOT_COMMAND_CHARS = /[_:{.]/;

function codeSpans(text: string): string[] {
  return [...text.matchAll(/`([^`]*)`/g)].map((m) => m[1] ?? '');
}

export function commandSpans(text: string): string[] {
  return codeSpans(text).filter((span) => /^[a-z]\S* /.test(span) && !NOT_COMMAND_CHARS.test(span));
}

export function imageProblems(text: string, image: readonly string[]): string[] {
  const words = commandSpans(text).map((span) => span.split(' ')[0] ?? '');
  return [...new Set(words.filter((word) => !image.includes(word)))].map(
    (word) => `command not in the image: ${word}`,
  );
}

export function nameProblems(skill: DevSkill): string[] {
  return skill.name === skill.key ? [] : [`name '${skill.name}' differs from key '${skill.key}'.`];
}

export function lengthProblems(skill: DevSkill): string[] {
  const texts = [
    { label: 'instructions', text: skill.instructions, max: SKILL_TEXT_MAX },
    { label: 'description', text: skill.description, max: SKILL_DESCRIPTION_MAX },
  ];
  return texts.flatMap(({ label, text, max }) => {
    if (text.trim() === '') return [`${label} is empty.`];
    return text.length > max ? [`${label} is ${text.length} characters, over ${max}.`] : [];
  });
}

export function edgeLineProblems(instructions: string): string[] {
  if (instructions.trim() === '') return [];
  const lines = instructions.split('\n');
  const problems: string[] = [];
  if (/^\s*$/.test(lines[0] ?? '')) problems.push('instructions start with a blank line.');
  if (/^\s*$/.test(lines.at(-1) ?? '')) problems.push('instructions end with a blank line.');
  return problems;
}

export function outsideNameProblems(text: string, hashes: readonly string[]): string[] {
  const words = new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? []);
  const found = [...words].filter((word) =>
    hashes.includes(createHash('sha256').update(word).digest('hex')),
  );
  return found.map((word) => `'${word}' names an outside product.`);
}

export function skillProblems(skill: DevSkill, facts: SkillFacts): string[] {
  const text = `${skill.description}\n${skill.instructions}`;
  const named = namedActions(text, facts);
  return [
    ...unknownTokenProblems(text, facts.tools),
    ...offPlanActionProblems(named, facts.planActionsOff),
    ...requiresProblems(skill.requires, named),
    ...repeatedRequiresProblems(skill.requires),
    ...devflowProblems(text, facts.devflowCommands),
    ...settingProblems(text, facts.settingsOn),
    ...standardProblems(text, facts),
    ...imageProblems(text, facts.imageCommands),
    ...nameProblems(skill),
    ...lengthProblems(skill),
    ...edgeLineProblems(skill.instructions),
    ...outsideNameProblems(text, facts.outsideNameHashes),
  ];
}
