/**
 * The skill lines of the `<your_environment>` block: the agent's skills, how to load one, and the
 * full text of the skills preloaded for a sub-agent. Pure; environment-block.ts decides where they
 * sit in the block.
 */
import type { RunContext } from '@magnet/runtime-contracts';
import { neutraliseEnvironmentTags } from './environment-escape.js';
import { escapeField } from './environment-tools.js';

type Skill = NonNullable<RunContext['skills']>[number];

/** The fixed line that ends one preloaded skill's block. */
const SKILL_CLOSE = '</preloaded_skill>';

/** A `</preloaded_skill>` tag, any case, with stray whitespace. */
const SKILL_CLOSE_TAG = /<\s*\/\s*preloaded_skill\s*>/gi;

/**
 * One skill: `key: name - description`, escaped so stored text cannot close the block.
 * @param s - the skill.
 * @returns the line.
 */
export function skillLine(s: { key: string; name: string; description: string }): string {
  return `- ${escapeField(s.key)}: ${escapeField(s.name)} - ${escapeField(s.description)}`;
}

/**
 * One preloaded skill as a block: an opening line naming the escaped key, the text as written,
 * and the closing line. The text cannot end its block or the environment block.
 */
function skillBlock(s: Skill & { instructions: string }): string {
  const key = escapeField(s.key).replace(/"/g, '&quot;');
  const text = neutraliseEnvironmentTags(s.instructions).replace(
    SKILL_CLOSE_TAG,
    '&lt;/preloaded_skill&gt;',
  );
  return [`<preloaded_skill key="${key}">`, text, SKILL_CLOSE].join('\n');
}

/** Whether a skill carries its full text. */
function isPreloaded(s: Skill): s is Skill & { instructions: string } {
  return s.instructions !== undefined;
}

/**
 * The sentence after the list when the agent has skills the list leaves out. It names only their
 * count, which changes when skills are added or removed, so the cached context stays the same.
 */
function moreSkillsLine(more: number | undefined): string[] {
  if (more === undefined || more <= 0) return [];
  return [`You have ${more} more skills; the ones that fit a task are listed with the task.`];
}

/**
 * The agent's skills with how to load one; nothing when it has none. Skills that carry their full
 * text follow the list in blocks, and the load sentence stays only while a listed skill has none.
 * @param context - the run context; only `skills` is read.
 * @returns the skill lines, or an empty list.
 */
export function skillLines(context: RunContext): string[] {
  const skills = context.skills ?? [];
  if (skills.length === 0) return [];
  const preloaded = skills.filter(isPreloaded);
  return [
    'Your skills:',
    ...skills.map(skillLine),
    ...moreSkillsLine(context.skillsMore),
    ...(preloaded.length === 0
      ? []
      : [
          'These skills are loaded in full below; do not load them again:',
          ...preloaded.map(skillBlock),
        ]),
    ...(preloaded.length === skills.length
      ? []
      : [
          'When a skill fits the task, load its instructions with the skills tool before you start.',
        ]),
  ];
}
