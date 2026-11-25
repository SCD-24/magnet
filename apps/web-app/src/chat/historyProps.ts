import type { Chat } from './useChat';

/**
 * The props that show a chat's history state on a Thread.
 * @param chat - the chat.
 * @returns its status and retry, and its older history (whether some is left, its load status,
 *   and the load that is also its Retry).
 */
export function historyProps(chat: Pick<Chat, 'history' | 'retryHistory' | 'previous'>) {
  return {
    status: chat.history === 'idle' ? ('ready' as const) : chat.history,
    onRetry: chat.retryHistory,
    previous: chat.previous,
  };
}
