import type { RunContext } from '@magnet/runtime-contracts';
import { neutraliseEnvironmentTags } from './environment-escape.js';
import { escapeField } from './environment-tools.js';

type Skill = NonNullable<RunContext['skills']>[number];

const SKILL_CLOSE = '</preloaded_skill>';

const SKILL_CLOSE_TAG = /<\s*\/\s*preloaded_skill\s*>/gi;

export function skillLine(s: { key: string; name: string; description: string }): string {
  return `- ${escapeField(s.key)}: ${escapeField(s.name)} - ${escapeField(s.description)}`;
}

function skillBlock(s: Skill & { instructions: string }): string {
  const key = escapeField(s.key).replace(/"/g, '&quot;');
  const text = neutraliseEnvironmentTags(s.instructions).replace(
    SKILL_CLOSE_TAG,
    '&lt;/preloaded_skill&gt;',
  );
  return [`<preloaded_skill key="${key}">`, text, SKILL_CLOSE].join('\n');
}

function isPreloaded(s: Skill): s is Skill & { instructions: string } {
  return s.instructions !== undefined;
}

function moreSkillsLine(more: number | undefined): string[] {
  if (more === undefined || more <= 0) return [];
  return [`You have ${more} more skills; the ones that fit a task are listed with the task.`];
}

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
