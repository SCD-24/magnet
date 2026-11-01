import type { AgentMessageItem } from '@magnet/api-contract';

/**
 * True when an agent message belongs to the thread: it is written there, or it is a delegation
 * whose sender ran in this thread (the row itself lives in the new child thread).
 * @param item - the agent message.
 * @param threadId - the viewed thread.
 * @returns whether the thread shows the message.
 */
export function belongsToThread(item: AgentMessageItem, threadId: string): boolean {
  if (item.thread_id === threadId) return true;
  return item.kind === 'delegation' && item.sender_thread_id === threadId;
}
