import type { Agent } from '../api';
import type { AgentChatLink } from './AgentMessageCard';
import { EmptyChat } from './EmptyChat';
import { Thread } from './Thread';
import type { Chat } from './useChat';

/** Props of ConversationThread. */
export interface ConversationThreadProps {
  agent: Agent;
  agents: Agent[];
  chat: Chat;
  focusId?: string;
  focusMessageId?: string;
  onOpenAgentChat: (link: AgentChatLink) => void;
  onPick: (text: string) => void;
  greeting: boolean;
}

/**
 * The conversation's message list with its empty state.
 * @param props - the agent, chat state and callbacks.
 * @returns the thread.
 */
export function ConversationThread(props: ConversationThreadProps) {
  const { agent, agents, chat, focusId, onPick } = props;
  const { state, posting, send, approvals } = chat;
  return (
    <Thread
      turns={state.turns}
      agents={agents}
      approvals={approvals}
      focusId={focusId}
      focusMessageId={props.focusMessageId}
      onOpenAgentChat={props.onOpenAgentChat}
      status={chat.history === 'idle' ? 'ready' : chat.history}
      onRetry={chat.retryHistory}
      errorMessage="Could not load this conversation."
      streaming={state.working ? agent : undefined}
      pending={chat.pending}
      replyAgent={agent}
      onRetryTurn={chat.retry}
      onCancel={chat.cancel}
      onResend={send}
      resendDisabled={posting}
      empty={<EmptyChat agent={agent} onPick={onPick} greeting={props.greeting} />}
    />
  );
}
