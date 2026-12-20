import type { Agent } from '../api';
import { ARCHIVED_CHAT_TEXT } from './sendFailure';
import type { Chat } from './useChat';

export const PROVIDER_LOCK_REASON = 'Connect a model provider to send messages.';

export function archivedProps(agent: Agent, handle: string) {
  if (agent.status !== 'archived') return {};
  return {
    disabled: true,
    disabledReason: `${handle} is archived. Unarchive to send messages.`,
  };
}

export function archivedChatProps(chat: Chat) {
  if (!chat.archived) return {};
  return { disabled: true, disabledReason: `${ARCHIVED_CHAT_TEXT}. Start a new chat to continue.` };
}

export function providerLockProps(gated: boolean) {
  if (!gated) return {};
  return { disabled: true, disabledReason: PROVIDER_LOCK_REASON };
}
