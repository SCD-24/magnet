import type { AgentMessageItem } from '@magnet/api-contract';

export function belongsToThread(item: AgentMessageItem, threadId: string): boolean {
  if (item.thread_id === threadId) return true;
  return item.kind === 'delegation' && item.sender_thread_id === threadId;
}
