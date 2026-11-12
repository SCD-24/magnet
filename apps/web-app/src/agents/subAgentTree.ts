import type { SubAgentView } from '@magnet/api-contract';

/** A sub-agent with the sub-agents it created itself. */
export interface SubAgentNode {
  subAgent: SubAgentView;
  children: SubAgentNode[];
}

/**
 * Nests each sub-agent under the sub-agent that created it, keeping the list's order. One whose
 * parent is not in the list (the list is bounded) stays at the top, so it is never hidden.
 * @param list - the task's sub-agents, flat.
 * @returns the top-level sub-agents with their children.
 */
export function subAgentTree(list: SubAgentView[]): SubAgentNode[] {
  const nodes = new Map<string, SubAgentNode>();
  list.forEach((subAgent) => nodes.set(subAgent.id, { subAgent, children: [] }));
  const roots: SubAgentNode[] = [];
  nodes.forEach((node) => {
    const parent = nodes.get(node.subAgent.parent_sub_agent_id ?? '');
    (parent && parent !== node ? parent.children : roots).push(node);
  });
  return roots;
}

/**
 * The one line a chat shows for a task's sub-agents until it is expanded.
 * @param list - the task's sub-agents.
 * @returns for example '3 sub-agents · 2 running'.
 */
export function subAgentSummary(list: SubAgentView[]): string {
  const total = `${String(list.length)} ${list.length === 1 ? 'sub-agent' : 'sub-agents'}`;
  const running = list.filter((subAgent) => subAgent.status === 'running').length;
  return running > 0 ? `${total} · ${String(running)} running` : total;
}
