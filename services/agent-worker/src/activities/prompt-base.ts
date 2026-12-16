/**
 * The shared base of the model prompt (`system`): the platform text that depends on the offered
 * tools alone. Agents on one provider and model with the same tools send the same bytes here, so
 * a provider can serve it from cache for the second agent. The agent's own text (identity,
 * instructions, folders, skills, guidance, pinned documents) is never in it: it goes in `context`
 * (environment-block.ts, prompt-context.ts). Pure, and it takes the tools only, so no agent, user
 * or tenant value can reach it.
 */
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

/** Choosing clause for spawn_subagent; said only in the choosing line. */
export const CHOICE_SUBAGENT = 'spawn_subagent for a part of this task, done with your own tools';
/** Choosing clause for delegate_task; said only in the choosing line. */
export const CHOICE_DELEGATE =
  'delegate_task to hand a task to another agent that is better suited, and wait for its answer';
/** Choosing clause for send_agent_message; said only in the choosing line. */
export const CHOICE_MESSAGE =
  'send_agent_message to tell or ask a teammate something without waiting';
/** Fewest offered agent tools (sub-agent, delegate, message) before the choosing line is said. */
export const MIN_TOOLS_TO_CHOOSE = 2;
/** Each agent tool's ref with its choosing clause, in the order the clauses are said. */
const CHOICES: readonly (readonly [string, string])[] = [
  [SPAWN_SUBAGENT_TOOL_REF, CHOICE_SUBAGENT],
  [DELEGATE_TOOL_REF, CHOICE_DELEGATE],
  [AGENT_MESSAGE_TOOL_REF, CHOICE_MESSAGE],
];

/**
 * The VM facts that apply to the offered actions: install lines need their action.
 * With exec_root, ROOT_FACTS take the no-root fact's place and the install-only fact is dropped.
 */
function vmFacts(tools: readonly AgentTool[]): readonly string[] {
  const root = offers(tools, COMPUTER_TOOL, ROOT_ACTION);
  return VM_FACTS.filter(
    (f) =>
      (canInstall(tools) || !f.includes(INSTALL_ACTION)) &&
      !(root && f.startsWith(INSTALL_ONLY_FACT_START)),
  ).flatMap((f) => (root && f.startsWith(NO_ROOT_FACT_START) ? ROOT_FACTS : [f]));
}

/**
 * VM facts, command lists, then exec, waiting, browser, program and approval rules; only when a
 * computer tool is granted. Where the computer runs is per agent and is not here.
 */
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

/** The secrets rules; only when the secrets tool is granted. */
function secretLines(tools: readonly AgentTool[]): string[] {
  return granted(tools, SECRETS_TOOL) ? [SECRET_RULES] : [];
}

/**
 * When to propose a skill; only with skills propose granted. Sub-agents never hold it, and the
 * Guard refuses proposals outside tasks the user typed; the guidance itself says so (the
 * unattended block covers only unattended runs), so no per-task fact is read here.
 */
function proposeLines(tools: readonly AgentTool[]): string[] {
  return offers(tools, SKILLS_TOOL, PROPOSE_ACTION) ? [SKILL_PROPOSE_GUIDANCE] : [];
}

/**
 * How to choose between the offered agent tools; said whenever spawn_subagent is offered, otherwise
 * only when at least two of them are offered.
 */
function choosingLines(tools: readonly AgentTool[]): string[] {
  const clauses = CHOICES.filter(([ref]) => tools.some((t) => t.toolRef === ref)).map(([, c]) => c);
  const spawn = tools.some((t) => t.toolRef === SPAWN_SUBAGENT_TOOL_REF);
  if (!spawn && clauses.length < MIN_TOOLS_TO_CHOOSE) return [];
  return [`To choose: use ${clauses.join('; ')}.`];
}

/**
 * Build the shared base: the first `<your_environment>` block, which says what the offered tools
 * are and how to use them. The agent's own `<your_environment>` block follows in `context`.
 * @param tools - the tools offered this turn; the only input, so the text is the same for every
 *   agent with these tools.
 * @returns the block; never empty (with no tools it says so).
 */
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
