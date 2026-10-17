import { AgentMessageItem } from '@magnet/api-contract';
import type { ThreadItem } from './api';

/**
 * Whether a thread item is a well-formed agent-to-agent message (its text is untrusted).
 * @param item - a history or stream item.
 * @returns true when the item matches the contract's AgentMessageItem.
 */
export function isAgentMessageItem(item: ThreadItem): item is AgentMessageItem {
  return AgentMessageItem.safeParse(item).success;
}
