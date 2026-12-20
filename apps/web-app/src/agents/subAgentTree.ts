import type { SubAgentView } from '@magnet/api-contract';

export interface SubAgentNode {
  subAgent: SubAgentView;
  children: SubAgentNode[];
}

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

export function subAgentSummary(list: SubAgentView[]): string {
  const total = `${String(list.length)} ${list.length === 1 ? 'sub-agent' : 'sub-agents'}`;
  const running = list.filter((subAgent) => subAgent.status === 'running').length;
  return running > 0 ? `${total} · ${String(running)} running` : total;
}
