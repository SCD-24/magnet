import type { ToolRisk } from './tool-catalog.js';

/**
 * What became of a first-party action that a stored agent spec may still name: `to` is the
 * action's new name, or `null` when the action was removed; `risk` is the risk class the old
 * action had (#841). A test fails when `risk` differs from the one FIRST_PARTY_ACTIONS_EVER records
 * for the old name, or when the new action is riskier than it, so a rename cannot widen what a
 * stored spec grants.
 */
export interface FirstPartyActionRename {
  to: string | null;
  risk: ToolRisk;
}

/** Renames and removals per first-party tool id: `{ [toolId]: { [oldAction]: { to, risk } } }`. */
export type FirstPartyActionRenames = Readonly<
  Record<string, Readonly<Record<string, FirstPartyActionRename>>>
>;

/**
 * Seed actions that were renamed or removed, by tool id and old action name (#835). Stored
 * agent definitions are immutable versions, so a spec written before a rename keeps the old name
 * for good, and the sync check of #830 would refuse every deploy, rollback, SetAgentSetup and
 * SetDelegationTargets that activates it. The registry applies this map to a stored allowlist
 * when it reads it for a sync (the stored spec is not rewritten): an old name becomes its new
 * name, and a removed action (`to: null`) is dropped. Add an entry in the same change that renames
 * or removes a seed action, and keep the old name in FIRST_PARTY_ACTIONS_EVER; a test fails when
 * an entry names an action that never existed or is still current, points at one that does not
 * exist, or points at a riskier one than the old action. No first-party action has been renamed
 * yet, so the map is empty.
 */
export const FIRST_PARTY_ACTION_RENAMES: FirstPartyActionRenames = {};

/**
 * Applies `renames` to the actions of one first-party tool: an old name becomes the new one, a
 * removed action is dropped, and the result has no duplicates. Names that are not in the map are
 * kept, so a misspelt action still reaches the unknown-action check.
 * @param toolId - first-party tool id.
 * @param actions - actions as stored in the spec.
 * @param renames - the rename map; defaults to FIRST_PARTY_ACTION_RENAMES.
 * @returns the current action names.
 */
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
