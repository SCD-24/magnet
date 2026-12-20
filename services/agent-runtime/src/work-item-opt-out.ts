import { Code, ConnectError } from '@connectrpc/connect';
import type { RoutingDeps } from './routing.js';

export const WORK_ITEM_TOOL_ID = 'work_item';

export async function recipientOptedOut(
  deps: Pick<RoutingDeps, 'agents'>,
  userId: string,
  agentId: string,
): Promise<boolean> {
  try {
    const agent = await deps.agents.getAgent({ userId, agentId });
    if (agent.definitionVersion === '') return false;
    return agent.tools !== undefined && !agent.tools.some((t) => t.toolId === WORK_ITEM_TOOL_ID);
  } catch (error) {
    if (ConnectError.from(error).code === Code.NotFound) return false;
    throw error;
  }
}
