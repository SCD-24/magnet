import { AgentMessageItem } from '@magnet/api-contract';
import type { ThreadItem } from './api';

export function isAgentMessageItem(item: ThreadItem): item is AgentMessageItem {
  return AgentMessageItem.safeParse(item).success;
}
