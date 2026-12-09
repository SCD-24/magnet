import type { Agent } from '../api';
import { ARCHIVED_CHAT_TEXT } from './sendFailure';
import type { Chat } from './useChat';

/** The reason the composer gives while no model provider is connected. */
export const PROVIDER_LOCK_REASON = 'Connect a model provider to send messages.';

/** An archived agent receives no messages: the composer is off and says why. */
export function archivedProps(agent: Agent, handle: string) {
  if (agent.status !== 'archived') return {};
  return {
    disabled: true,
    disabledReason: `${handle} is archived. Unarchive to send messages.`,
  };
}

/** A 1:1 thread that is archived takes no messages: the composer is off and says why. */
export function archivedChatProps(chat: Chat) {
  if (!chat.archived) return {};
  return { disabled: true, disabledReason: `${ARCHIVED_CHAT_TEXT}. Start a new chat to continue.` };
}

/** With no model provider connected nothing can be answered: the composer is off and says why. Spread before the archived props so their reasons win. */
export function providerLockProps(gated: boolean) {
  if (!gated) return {};
  return { disabled: true, disabledReason: PROVIDER_LOCK_REASON };
}
