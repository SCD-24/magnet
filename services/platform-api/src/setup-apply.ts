import type { AgentToolGrant } from '@magnet/api-contract';
import type { SetupAddition } from '@magnet/api-contract/setups';

export interface SetupAdded {
  tools: AgentToolGrant[];
  added: SetupAddition[];
}

export interface SetupSwitch extends SetupAdded {
  removed: SetupAddition[];
}

const copyGrant = (t: AgentToolGrant): AgentToolGrant => ({ ...t, actions: [...t.actions] });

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

function byTool(added: readonly SetupAddition[]): Map<string, Set<string>> {
  const drop = new Map<string, Set<string>>();
  for (const a of added) {
    const actions = drop.get(a.tool_id) ?? new Set<string>();
    a.actions.forEach((action) => actions.add(action));
    drop.set(a.tool_id, actions);
  }
  return drop;
}

export function removeSetup(
  current: readonly AgentToolGrant[],
  added: readonly SetupAddition[],
): AgentToolGrant[] {
  const drop = byTool(added);
  return current
    .map((t) => ({ ...t, actions: t.actions.filter((a) => !drop.get(t.tool_id)?.has(a)) }))
    .filter((t) => t.actions.length > 0);
}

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

export function switchSetup(
  current: readonly AgentToolGrant[],
  currentSetup: { added: readonly SetupAddition[] } | undefined,
  target: { tools: readonly AgentToolGrant[] } | undefined,
): SetupSwitch {
  const recorded = currentSetup?.added ?? [];
  const removed = heldAdditions(current, recorded);
  return { ...addSetup(removeSetup(current, recorded), target?.tools ?? []), removed };
}
