import type { AgentToolGrant } from '@magnet/api-contract';
import type { SetupAddition } from '@magnet/api-contract/setups';

/** An allowlist after a setup was added, with exactly what the setup added to it. */
export interface SetupAdded {
  tools: AgentToolGrant[];
  added: SetupAddition[];
}

/** An allowlist after a switch of setup: what the old setup lost and what the new one added. */
export interface SetupSwitch extends SetupAdded {
  /** The old setup's additions that were in the allowlist and are subtracted. */
  removed: SetupAddition[];
}

const copyGrant = (t: AgentToolGrant): AgentToolGrant => ({ ...t, actions: [...t.actions] });

/**
 * Add a setup's grants to an allowlist. For each setup grant, the actions the agent's grant of
 * that tool lacks are added: a tool the agent lacks is added at the setup's version after the
 * existing tools (in setup order), a tool the agent has keeps its version and place.
 * @param current - the agent's allowlist.
 * @param setupTools - the setup's grants.
 * @returns the new allowlist and exactly the actions that were added, per tool.
 */
export function addSetup(
  current: readonly AgentToolGrant[],
  setupTools: readonly AgentToolGrant[],
): SetupAdded {
  const tools = current.map(copyGrant);
  const added: SetupAddition[] = [];
  for (const grant of setupTools) {
    const have = tools.find((t) => t.tool_id === grant.tool_id);
    const held = new Set(have?.actions ?? []);
    const missing = [...new Set(grant.actions)].filter((a) => !held.has(a));
    if (missing.length === 0) continue;
    if (have === undefined) tools.push({ ...grant, actions: missing });
    else have.actions.push(...missing);
    added.push({ tool_id: grant.tool_id, actions: [...missing] });
  }
  return { tools, added };
}

/** The actions to subtract, by tool id. */
function byTool(added: readonly SetupAddition[]): Map<string, Set<string>> {
  const drop = new Map<string, Set<string>>();
  for (const a of added) {
    const actions = drop.get(a.tool_id) ?? new Set<string>();
    a.actions.forEach((action) => actions.add(action));
    drop.set(a.tool_id, actions);
  }
  return drop;
}

/**
 * Subtract a setup's recorded additions from an allowlist: exactly the `added` actions leave the
 * grant of the matching tool, and a tool left with no actions is dropped. Nothing is added back
 * and no default is restored.
 * @param current - the agent's allowlist.
 * @param added - what the setup added when it was applied.
 * @returns the allowlist without those actions.
 */
export function removeSetup(
  current: readonly AgentToolGrant[],
  added: readonly SetupAddition[],
): AgentToolGrant[] {
  const drop = byTool(added);
  return current
    .map((t) => ({ ...t, actions: t.actions.filter((a) => !drop.get(t.tool_id)?.has(a)) }))
    .filter((t) => t.actions.length > 0);
}

/** The part of `added` that the allowlist holds, which {@link removeSetup} subtracts. */
function heldAdditions(
  current: readonly AgentToolGrant[],
  added: readonly SetupAddition[],
): SetupAddition[] {
  return [...byTool(added)].flatMap(([toolId, drop]) => {
    const held = current.find((t) => t.tool_id === toolId)?.actions ?? [];
    const actions = held.filter((a) => drop.has(a));
    return actions.length > 0 ? [{ tool_id: toolId, actions }] : [];
  });
}

/**
 * Switch an agent from one setup to another: the current setup's recorded additions are
 * subtracted first, then the target's grants are added. No target means General, which adds
 * nothing.
 * @param current - the agent's allowlist.
 * @param currentSetup - the setup the agent has (its recorded additions); undefined for none.
 * @param target - the setup to switch to (its grants); undefined for General.
 * @returns the new allowlist, what the target added and what the old setup lost.
 */
export function switchSetup(
  current: readonly AgentToolGrant[],
  currentSetup: { added: readonly SetupAddition[] } | undefined,
  target: { tools: readonly AgentToolGrant[] } | undefined,
): SetupSwitch {
  const recorded = currentSetup?.added ?? [];
  const removed = heldAdditions(current, recorded);
  return { ...addSetup(removeSetup(current, recorded), target?.tools ?? []), removed };
}
