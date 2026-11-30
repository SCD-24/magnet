import { Code, ConnectError } from '@connectrpc/connect';
import type { RoutingDeps } from './routing.js';

/** The tool whose removal from an agent's definition is how its owner opts it out of item wakes. */
export const WORK_ITEM_TOOL_ID = 'work_item';

/**
 * Whether the recipient's active definition has no `work_item` tool, so its owner has opted it out
 * of being woken for items. Only an explicit tool list without it counts (an empty list too): a
 * registry that does not report tools, or one that does not know the agent (archived or deleted:
 * the wake path skips it as it always did), is not an opt-out. Any other lookup error is thrown,
 * so the event is retried.
 * @param deps - the registry client.
 * @param userId - the tenant of the event.
 * @param agentId - the recipient.
 */
export async function recipientOptedOut(
  deps: Pick<RoutingDeps, 'agents'>,
  userId: string,
  agentId: string,
): Promise<boolean> {
  try {
    const agent = await deps.agents.getAgent({ userId, agentId });
    return agent.tools !== undefined && !agent.tools.some((t) => t.toolId === WORK_ITEM_TOOL_ID);
  } catch (error) {
    if (ConnectError.from(error).code === Code.NotFound) return false;
    throw error;
  }
}
