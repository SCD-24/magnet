import type { ToolRisk } from './tool-catalog.js';

export interface FirstPartyActionRename {
  to: string | null;
  risk: ToolRisk;
}

export type FirstPartyActionRenames = Readonly<
  Record<string, Readonly<Record<string, FirstPartyActionRename>>>
>;

export const FIRST_PARTY_ACTION_RENAMES: FirstPartyActionRenames = {};

export function renameFirstPartyActions(
  toolId: string,
  actions: readonly string[],
  renames: FirstPartyActionRenames = FIRST_PARTY_ACTION_RENAMES,
): string[] {
  const forTool = Object.hasOwn(renames, toolId) ? (renames[toolId] ?? {}) : {};
  const out: string[] = [];
  for (const action of actions) {
    const target = Object.hasOwn(forTool, action) ? forTool[action]?.to : action;
    if (target !== null && target !== undefined && !out.includes(target)) out.push(target);
  }
  return out;
}
