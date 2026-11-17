import { createHash } from 'node:crypto';

import { FIRST_PARTY_TOOL_SEEDS } from '../first-party-tools.js';
import { PLAN_ACTIONS } from '../plan.js';
import { DEV_SKILL_KEYS, SKILL_DESCRIPTION_MAX, skillRequirementKey } from '../skills.js';
import { DEV_TEXT_KEYS, type DevSkill } from './dev-skill.js';
import { DEVFLOW_COMMANDS } from './devflow-commands.js';

/** Longest instructions a development-workflow skill may have. */
export const SKILL_TEXT_MAX = 15_000;

/** sha256 hex digests of the outside product names a skill text may not contain. */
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

/** One first-party tool as the model sees it: `<name>__<action>`, kept as `<id>:<action>`. */
export interface ToolFacts {
  readonly id: string;
  readonly name: string;
  readonly actions: readonly string[];
}

/** Everything a skill text may name, and what it may not. */
export interface SkillFacts {
  readonly tools: readonly ToolFacts[];
  /** Plan actions that are not on. */
  readonly planActionsOff: readonly string[];
  readonly devflowCommands: readonly string[];
  /** Skill keys that have a text and may be named. */
  readonly textKeys: readonly string[];
  /** Skill keys reserved without a text yet; never named. */
  readonly reservedKeys: readonly string[];
  readonly outsideNameHashes: readonly string[];
}

/** The action names of one seed's schema. */
function seedActions(schema: Record<string, unknown>): string[] {
  const actions = schema['actions'];
  return typeof actions === 'object' && actions !== null ? Object.keys(actions) : [];
}

/** The keys of {@link DEV_SKILL_KEYS} that are not in `allowed`. */
function keysWithoutText(allowed: readonly string[]): string[] {
  return DEV_SKILL_KEYS.filter((key) => !allowed.includes(key));
}

/**
 * The facts a skill text is checked against, read from the contract.
 * @returns first-party tools, plan actions not on, devflow commands, skill keys and name digests.
 */
export function skillFacts(): SkillFacts {
  return {
    tools: FIRST_PARTY_TOOL_SEEDS.map((seed) => ({
      id: seed.id,
      name: seed.name,
      actions: seedActions(seed.schema),
    })),
    planActionsOff: PLAN_ACTIONS.filter((action) => !action.on).map((action) => action.name),
    devflowCommands: DEVFLOW_COMMANDS,
    textKeys: DEV_TEXT_KEYS,
    reservedKeys: keysWithoutText(DEV_TEXT_KEYS),
    outsideNameHashes: OUTSIDE_NAME_HASHES,
  };
}

/** What separates a tool name from its action in a model-facing tool name. */
const SEPARATOR = '__';

/** Every `<word>__<word>` token of a text, in order. */
function tokens(text: string): string[] {
  return (text.match(/\w+/g) ?? []).filter((word) => {
    const at = word.indexOf(SEPARATOR);
    return at > 0 && at + SEPARATOR.length < word.length;
  });
}

/** The requirement key a token names, split at its first `__`, or undefined when none. */
function resolveToken(token: string, tools: readonly ToolFacts[]): string | undefined {
  const at = token.indexOf(SEPARATOR);
  const name = token.slice(0, at);
  const action = token.slice(at + SEPARATOR.length);
  const tool = tools.find((t) => t.name === name && t.actions.includes(action));
  return tool === undefined ? undefined : skillRequirementKey(tool.id, action);
}

/**
 * The tool actions a text names.
 * @param text - a skill text.
 * @param facts - what the text is checked against.
 * @returns sorted, de-duplicated `<tool id>:<action>` keys of every known `<name>__<action>`.
 */
export function namedActions(text: string, facts: SkillFacts = skillFacts()): string[] {
  const keys = tokens(text).map((token) => resolveToken(token, facts.tools));
  return [...new Set(keys.filter((key): key is string => key !== undefined))].sort();
}

/**
 * Tokens that are not an action of a first-party tool.
 * @param text - a skill text.
 * @param tools - the first-party tools.
 * @returns one problem per unknown token.
 */
export function unknownTokenProblems(text: string, tools: readonly ToolFacts[]): string[] {
  const unknown = tokens(text).filter((token) => resolveToken(token, tools) === undefined);
  return [...new Set(unknown)].map((t) => `'${t}' is not an action of a first-party tool.`);
}

/**
 * Plan actions named that are not on.
 * @param named - the requirement keys the text names.
 * @param off - plan actions that are not on.
 * @returns one problem per named plan action that is not on.
 */
export function offPlanActionProblems(named: readonly string[], off: readonly string[]): string[] {
  return off
    .filter((action) => named.includes(skillRequirementKey('plan', action)))
    .map((action) => `Plan action '${action}' is named but is not on.`);
}

/**
 * Differences between `requires` and the actions the text names.
 * @param requires - the skill's `requires`.
 * @param named - the requirement keys the text names.
 * @returns a problem naming the missing entries and one naming the extra entries.
 */
export function requiresProblems(requires: readonly string[], named: readonly string[]): string[] {
  const missing = named.filter((key) => !requires.includes(key));
  const extra = [...new Set(requires.filter((key) => !named.includes(key)))];
  const problems: string[] = [];
  if (missing.length > 0) problems.push(`requires is missing: ${missing.join(', ')}.`);
  if (extra.length > 0)
    problems.push(`requires has entries the text never names: ${extra.join(', ')}.`);
  return problems;
}

/**
 * Entries listed more than once in `requires`.
 * @param requires - the skill's `requires`.
 * @returns one problem per repeated entry.
 */
export function repeatedRequiresProblems(requires: readonly string[]): string[] {
  const repeated = requires.filter((key, i) => requires.indexOf(key) !== i);
  return [...new Set(repeated)].map((key) => `requires lists '${key}' more than once.`);
}

/**
 * `devflow <word>` where the word is not a devflow command.
 * @param text - a skill text.
 * @param commands - the devflow commands.
 * @returns one problem per unknown command.
 */
export function devflowProblems(text: string, commands: readonly string[]): string[] {
  const words = [...text.matchAll(/\bdevflow\s+([a-z][a-z-]*)/g)].map((m) => m[1] ?? '');
  const unknown = [...new Set(words.filter((word) => !commands.includes(word)))];
  return unknown.map((word) => `'devflow ${word}' is not a devflow command.`);
}

/**
 * Development-workflow skill keys named in a text that are not allowed there.
 * @param text - a skill text.
 * @param allowed - the keys a text may name.
 * @returns one problem per key of {@link DEV_SKILL_KEYS} outside `allowed` found as a whole word.
 */
export function skillKeyProblems(text: string, allowed: readonly string[]): string[] {
  const found = keysWithoutText(allowed).filter((key) =>
    new RegExp(`(?<![a-z0-9-])${key}(?![a-z0-9-])`).test(text),
  );
  return found.map((key) => `Skill '${key}' has no text and may not be named.`);
}

/**
 * Whether the name matches the key.
 * @param skill - the skill.
 * @returns a problem when `name` differs from `key`.
 */
export function nameProblems(skill: DevSkill): string[] {
  return skill.name === skill.key ? [] : [`name '${skill.name}' differs from key '${skill.key}'.`];
}

/**
 * Length limits of the instructions and the description.
 * @param skill - the skill.
 * @returns a problem per text that is empty or too long.
 */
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

/**
 * Lines of only whitespace at the start or end of the instructions.
 * @param instructions - the skill's instructions.
 * @returns a problem per edge that is a whitespace-only line.
 */
export function edgeLineProblems(instructions: string): string[] {
  if (instructions.trim() === '') return [];
  const lines = instructions.split('\n');
  const problems: string[] = [];
  if (/^\s*$/.test(lines[0] ?? '')) problems.push('instructions start with a blank line.');
  if (/^\s*$/.test(lines.at(-1) ?? '')) problems.push('instructions end with a blank line.');
  return problems;
}

/**
 * Words whose sha256 digest is one of the outside product name digests.
 * @param text - any text; it is lowercased and split into runs of [a-z0-9].
 * @param hashes - sha256 hex digests of the names not allowed.
 * @returns one problem per matched word, showing the word.
 */
export function outsideNameProblems(text: string, hashes: readonly string[]): string[] {
  const words = new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? []);
  const found = [...words].filter((word) =>
    hashes.includes(createHash('sha256').update(word).digest('hex')),
  );
  return found.map((word) => `'${word}' names an outside product.`);
}

/**
 * Every way a development-workflow skill disagrees with what exists.
 * @param skill - the skill to check.
 * @param facts - what the skill is checked against.
 * @returns one plain sentence per problem; [] when the skill is consistent.
 */
export function skillProblems(skill: DevSkill, facts: SkillFacts): string[] {
  const text = `${skill.description}\n${skill.instructions}`;
  const named = namedActions(text, facts);
  return [
    ...unknownTokenProblems(text, facts.tools),
    ...offPlanActionProblems(named, facts.planActionsOff),
    ...requiresProblems(skill.requires, named),
    ...repeatedRequiresProblems(skill.requires),
    ...devflowProblems(text, facts.devflowCommands),
    ...skillKeyProblems(text, facts.textKeys),
    ...nameProblems(skill),
    ...lengthProblems(skill),
    ...edgeLineProblems(skill.instructions),
    ...outsideNameProblems(text, facts.outsideNameHashes),
  ];
}
