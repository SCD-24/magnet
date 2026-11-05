import type { Chat } from './useChat';

/**
 * The props that show a chat's history state on a Thread.
 * @param chat - the chat.
 * @returns its status and retry.
 */
export function historyProps(chat: Pick<Chat, 'history' | 'retryHistory'>) {
  return {
    status: chat.history === 'idle' ? ('ready' as const) : chat.history,
    onRetry: chat.retryHistory,
  };
}
