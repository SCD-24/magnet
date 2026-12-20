import { ROOT_FACTS, VM_BASE_COMMANDS, VM_FACTS, VM_NOT_INSTALLED } from '@magnet/api-contract';
import {
  AGENT_MESSAGE_TOOL_REF,
  DELEGATE_TOOL_REF,
  SPAWN_SUBAGENT_TOOL_REF,
} from '@magnet/runtime-contracts';
import type { AgentTool } from '@magnet/runtime-contracts';
import {
  BROWSER_RULES,
  computerRuleLines,
  EXEC_RULES,
  EXEC_WAIT_RULE,
  INSTALL_ONLY_FACT_START,
  NO_ROOT_FACT_START,
  SECRET_RULES,
  SKILL_PROPOSE_GUIDANCE,
  WAKE_WHEN_RULE,
} from './environment-rules.js';
import {
  canInstall,
  COMPUTER_TOOL,
  granted,
  INSTALL_ACTION,
  missingLines,
  offers,
  toolLines,
} from './environment-tools.js';

const SECRETS_TOOL = 'secrets';
const SKILLS_TOOL = 'skills';
const PROPOSE_ACTION = 'propose';
const WAKE_ACTION = 'wake_when';
const ROOT_ACTION = 'exec_root';

export const CHOICE_SUBAGENT = 'spawn_subagent for a part of this task, done with your own tools';
export const CHOICE_DELEGATE =
  'delegate_task to hand a task to another agent that is better suited, and wait for its answer';
export const CHOICE_MESSAGE =
  'send_agent_message to tell or ask a teammate something without waiting';
export const MIN_TOOLS_TO_CHOOSE = 2;
const CHOICES: readonly (readonly [string, string])[] = [
  [SPAWN_SUBAGENT_TOOL_REF, CHOICE_SUBAGENT],
  [DELEGATE_TOOL_REF, CHOICE_DELEGATE],
  [AGENT_MESSAGE_TOOL_REF, CHOICE_MESSAGE],
];

function vmFacts(tools: readonly AgentTool[]): readonly string[] {
  const root = offers(tools, COMPUTER_TOOL, ROOT_ACTION);
  return VM_FACTS.filter(
    (f) =>
      (canInstall(tools) || !f.includes(INSTALL_ACTION)) &&
      !(root && f.startsWith(INSTALL_ONLY_FACT_START)),
  ).flatMap((f) => (root && f.startsWith(NO_ROOT_FACT_START) ? ROOT_FACTS : [f]));
}

function computerToolLines(tools: readonly AgentTool[]): string[] {
  if (!granted(tools, COMPUTER_TOOL)) return [];
  const commands = VM_BASE_COMMANDS.map((c) => c.command);
  return [
    vmFacts(tools).join(' '),
    `Installed commands: ${commands.join(', ')}.`,
    `Not installed: ${VM_NOT_INSTALLED.join(', ')}.`,
    EXEC_RULES,
    offers(tools, COMPUTER_TOOL, WAKE_ACTION) ? WAKE_WHEN_RULE : EXEC_WAIT_RULE,
    BROWSER_RULES,
    ...computerRuleLines((a) => offers(tools, COMPUTER_TOOL, a)),
  ];
}

function secretLines(tools: readonly AgentTool[]): string[] {
  return granted(tools, SECRETS_TOOL) ? [SECRET_RULES] : [];
}

function proposeLines(tools: readonly AgentTool[]): string[] {
  return offers(tools, SKILLS_TOOL, PROPOSE_ACTION) ? [SKILL_PROPOSE_GUIDANCE] : [];
}

function choosingLines(tools: readonly AgentTool[]): string[] {
  const clauses = CHOICES.filter(([ref]) => tools.some((t) => t.toolRef === ref)).map(([, c]) => c);
  const spawn = tools.some((t) => t.toolRef === SPAWN_SUBAGENT_TOOL_REF);
  if (!spawn && clauses.length < MIN_TOOLS_TO_CHOOSE) return [];
  return [`To choose: use ${clauses.join('; ')}.`];
}

export function sharedBaseBlock(tools: readonly AgentTool[]): string {
  return [
    '<your_environment>',
    ...toolLines(tools),
    ...missingLines(tools),
    ...computerToolLines(tools),
    ...secretLines(tools),
    ...proposeLines(tools),
    ...choosingLines(tools),
    '</your_environment>',
  ]
    .filter((l) => l !== '')
    .join('\n');
}
