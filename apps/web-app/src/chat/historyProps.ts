import type { Chat } from './useChat';

export function historyProps(chat: Pick<Chat, 'history' | 'retryHistory' | 'previous'>) {
  return {
    status: chat.history === 'idle' ? ('ready' as const) : chat.history,
    onRetry: chat.retryHistory,
    previous: chat.previous,
  };
}
