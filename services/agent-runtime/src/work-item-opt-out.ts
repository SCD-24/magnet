import { Code, ConnectError } from '@connectrpc/connect';
import type { RoutingDeps } from './routing.js';

/** The tool whose removal from an agent's definition is how its owner opts it out of item wakes. */
export const WORK_ITEM_TOOL_ID = 'work_item';

/**
 * Whether the recipient's active definition has no `work_item` tool, so its owner has opted it out
 * of being woken for items. A tool list without it is authoritative, an empty list too. Not an
 * opt-out: an agent with no active definition (the registry's empty `definitionVersion`, whose
 * tool list is always empty, so `no_active_version` stays the reason the wake is held), a reply
 * with no tools field (a test double; the real registry always sends the list), and an agent the
 * registry does not know (archived or deleted: the wake path skips it as it always did). Any other
 * lookup error is thrown, so the event is retried.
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
    if (agent.definitionVersion === '') return false;
    return agent.tools !== undefined && !agent.tools.some((t) => t.toolId === WORK_ITEM_TOOL_ID);
  } catch (error) {
    if (ConnectError.from(error).code === Code.NotFound) return false;
    throw error;
  }
}
