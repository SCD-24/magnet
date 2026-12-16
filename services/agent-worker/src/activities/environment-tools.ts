/**
 * The tool lines of the `<your_environment>` block: the tools an agent has and the first-party
 * tools it lacks. Pure; environment-block.ts decides where they sit in the block.
 */
import { FIRST_PARTY_TOOL_IDS } from '@magnet/api-contract';
import { isSetupOnlyTool } from '@magnet/api-contract/setups';
import type { AgentTool } from '@magnet/runtime-contracts';

export const COMPUTER_TOOL = 'computer';
export const INSTALL_ACTION = 'install_packages';
/** Tool id of the built-in agent tools (send_agent_message, delegate_task), named by model name. */
export const BUILTIN_TOOL = 'magnet';
/**
 * Opt-in tools (#958): a user switches them on, so an agent without one is not told it is missing.
 * That keeps the environment block of every other agent unchanged.
 */
const OPT_IN_TOOLS: readonly string[] = ['ask_user'];

/** Escape markup and flatten line breaks so stored text cannot close a block or fake lines. */
export function escapeField(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Whether any offered tool belongs to `toolId`.
 * @param tools - the tools offered this turn.
 * @param toolId - the tool id to look for.
 * @returns true when at least one offered tool has that id.
 */
export function granted(tools: readonly AgentTool[], toolId: string): boolean {
  return tools.some((t) => t.toolId === toolId);
}

/** The name an action is listed under, with the approval note on install_packages. */
function actionLabel(t: AgentTool): string {
  if (t.toolId === BUILTIN_TOOL) return escapeField(t.modelName);
  const name = escapeField(t.action);
  return t.toolId === COMPUTER_TOOL && t.action === INSTALL_ACTION
    ? `${name} (needs user approval)`
    : name;
}

/**
 * One `- tool: action, action` line per granted tool, in the order tools are offered.
 * @param tools - the tools offered this turn.
 * @returns the lines, or a single line saying there are no tools.
 */
export function toolLines(tools: readonly AgentTool[]): string[] {
  const groups = new Map<string, string[]>();
  for (const t of tools) {
    const actions = groups.get(t.toolId) ?? [];
    actions.push(actionLabel(t));
    groups.set(t.toolId, actions);
  }
  if (groups.size === 0) return ['You have no tools.'];
  const rows = [...groups].map(([id, actions]) => `- ${escapeField(id)}: ${actions.join(', ')}`);
  return ['Tools you have:', ...rows];
}

/**
 * Which first-party tools are not offered, with the computer said plainly. Setup-only and opt-in
 * tools are never listed as missing.
 * @param tools - the tools offered this turn.
 * @returns the computer line and the not-available line; either may be empty.
 */
export function missingLines(tools: readonly AgentTool[]): string[] {
  const missing = FIRST_PARTY_TOOL_IDS.filter(
    (id) =>
      id !== COMPUTER_TOOL &&
      !isSetupOnlyTool(id) &&
      !OPT_IN_TOOLS.includes(id) &&
      !granted(tools, id),
  );
  return [
    granted(tools, COMPUTER_TOOL) ? '' : 'You have no computer.',
    missing.length === 0 ? '' : `Not available: ${missing.join(', ')}.`,
  ];
}

/**
 * Whether `toolId`'s `action` is offered.
 * @param tools - the tools offered this turn.
 * @param toolId - the tool id.
 * @param action - the action name.
 * @returns true when that exact action is offered.
 */
export function offers(tools: readonly AgentTool[], toolId: string, action: string): boolean {
  return tools.some((t) => t.toolId === toolId && t.action === action);
}

/** Whether the computer's install_packages action is offered. */
export function canInstall(tools: readonly AgentTool[]): boolean {
  return offers(tools, COMPUTER_TOOL, INSTALL_ACTION);
}
