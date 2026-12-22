import { FIRST_PARTY_TOOL_IDS } from '@magnet/api-contract';
import { isSetupOnlyTool } from '@magnet/api-contract/setups';
import type { AgentTool } from '@magnet/runtime-contracts';

export const COMPUTER_TOOL = 'computer';
export const INSTALL_ACTION = 'install_packages';
export const BUILTIN_TOOL = 'magnet';
const OPT_IN_TOOLS: readonly string[] = ['ask_user', 'decision'];

export function escapeField(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\s+/g, ' ')
    .trim();
}

export function granted(tools: readonly AgentTool[], toolId: string): boolean {
  return tools.some((t) => t.toolId === toolId);
}

function actionLabel(t: AgentTool): string {
  if (t.toolId === BUILTIN_TOOL) return escapeField(t.modelName);
  const name = escapeField(t.action);
  return t.toolId === COMPUTER_TOOL && t.action === INSTALL_ACTION
    ? `${name} (needs user approval)`
    : name;
}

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

export function offers(tools: readonly AgentTool[], toolId: string, action: string): boolean {
  return tools.some((t) => t.toolId === toolId && t.action === action);
}

export function canInstall(tools: readonly AgentTool[]): boolean {
  return offers(tools, COMPUTER_TOOL, INSTALL_ACTION);
}
