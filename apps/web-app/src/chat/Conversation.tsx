import { useEffect, useRef, useState } from 'react';
import type { Agent, Api } from '../api';
import type { StepUpState } from '../auth';
import type { ComputerAccess } from '../computerApi';
import { PreflightCards } from '../gate/PreflightCards';
import type { StreamFactory } from '../stream';
import type { AgentChatLink } from './AgentMessageCard';
import { Composer, type ComposerDraft, type ComposerProps } from './Composer';
import { showsWorking } from './chatState';
import { stoppable } from './stopState';
import { EmptyChat } from './EmptyChat';
import { formatHandle } from './handle';
import { PackageOfferCard } from './PackageOfferCard';
import { PendingWakes, useWakeSignals } from './PendingWakes';
import { PlanThreadStrip } from './PlanThreadStrip';
import { SecretRequests } from './SecretRequestCard';
import { SubAgentSignals } from './TaskSubAgents';
import { Thread, type ThreadProps } from './Thread';
import { readsOf } from './threadReads';
import { historyProps } from './historyProps';
import { useChat, type Chat, type ChatDeps, type ReopenTarget } from './useChat';

/** The ChatViewProps a conversation uses. */
export interface ConversationBaseProps {
  agents: Agent[];
  api: Api;
  stream: StreamFactory;
  newId: () => string;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  resume?: StepUpState;
  focus?: StepUpState;
  focusComposer?: boolean;
}

export interface ConversationProps extends ConversationBaseProps {
  agent: Agent;
  /** Thread and message opened from a card's 'View @recipient's chat'. */
  reopen?: ReopenTarget;
  onOpenAgentChat: (link: AgentChatLink) => void;
  /** When set, this agent shows the first-agent greeting empty state. */
  greetAgentId?: string;
  /** Start a new thread instead of reopening the agent's latest one. */
  fresh?: boolean;
  /** Told whether the thread has any messages, so the header can offer New chat. */
  onHasMessages?: (has: boolean) => void;
  /** Computer API; with it a pending package reinstall offer shows as a card in the chat. */
  computer?: ComputerAccess;
}

function useDraft() {
  const [draft, setDraft] = useState<ComposerDraft | undefined>();
  const pick = (text: string): void =>
    setDraft((current) => ({ text, nonce: (current?.nonce ?? 0) + 1 }));
  return { draft, pick };
}

interface ConversationThreadProps {
  agent: Agent;
  agents: Agent[];
  chat: Chat;
  focusId?: string;
  focusMessageId?: string;
  onOpenAgentChat: (link: AgentChatLink) => void;
  onPick: (text: string) => void;
  greeting?: boolean;
  reads: Pick<ThreadProps, 'onVote' | 'onAskStatus'>;
}

function ConversationThread(props: ConversationThreadProps) {
  const { agent, agents, chat, onPick } = props;
  const { state } = chat;
  return (
    <Thread
      turns={state.turns}
      agents={agents}
      {...{ approvals: chat.approvals, questions: chat.questions, focusId: props.focusId }}
      focusMessageId={props.focusMessageId}
      onOpenAgentChat={props.onOpenAgentChat}
      {...historyProps(chat)}
      errorMessage="Could not load this conversation."
      streaming={state.working ? agent : undefined}
      pending={chat.pending}
      replyAgent={agent}
      onRetryTurn={chat.retry}
      onCancel={stoppable(state) ? chat.cancel : undefined}
      {...props.reads}
      {...sendProps(chat)}
      preflight={<PreflightCards state={state} />}
      empty={<EmptyChat agent={agent} onPick={onPick} greeting={props.greeting} />}
    />
  );
}

interface FooterProps {
  working: boolean;
  composer: ComposerProps;
}

function ConversationFooter({ working, composer }: FooterProps) {
  return (
    <>
      <div className="status" aria-live="polite">
        {working && <p>{composer.handle} is working…</p>}
      </div>
      <Composer {...composer} />
    </>
  );
}

function chatDeps(props: ConversationProps): ChatDeps {
  const { agent, api, stream, newId, stepUp, onUnauthorized, resume, focus, reopen, fresh } = props;
  return { agent, api, stream, newId, stepUp, onUnauthorized, resume, focus, reopen, fresh };
}

function sendProps(chat: Chat) {
  return { onResend: chat.send, resendDisabled: chat.posting };
}

function focusProps({ focusComposer }: ConversationProps) {
  return { focusOnMount: focusComposer };
}

/** An archived agent receives no messages: the composer is off and says why. */
function archivedProps(agent: Agent, handle: string) {
  if (agent.status !== 'archived') return {};
  return {
    disabled: true,
    disabledReason: `${handle} is archived. Unarchive to send messages.`,
  };
}

function composerProps(props: ConversationProps, chat: Chat, draft: ComposerDraft | undefined) {
  const handle = formatHandle(props.agent.handle);
  return {
    busy: chat.posting,
    onSend: chat.send,
    onSendNow: chat.state.pending.length > 0 ? chat.sendNow : undefined,
    attachments: { threadId: chat.threadId, onUnauthorized: props.onUnauthorized },
    draft,
    handle,
    ...focusProps(props),
    ...archivedProps(props.agent, handle),
  };
}

/** Tells the parent whether the thread has any messages. */
function useReportMessages(report: ((has: boolean) => void) | undefined, has: boolean): void {
  useEffect(() => {
    report?.(has);
  }, [report, has]);
}

/** Counts the agent's replies, updated only once the agent stopped working (a reply finished). */
function useSettledReplies(chat: Chat): number {
  const settled = useRef(0);
  if (!chat.state.working) {
    settled.current = chat.state.turns.filter((turn) => turn.role === 'agent').length;
  }
  return settled.current;
}

interface OfferCardProps {
  conversation: ConversationProps;
  chat: Chat;
}

/** The package reinstall offer card, when the computer API is there. */
function OfferCard({ conversation, chat }: OfferCardProps) {
  const { computer, agent, onUnauthorized } = conversation;
  const replies = useSettledReplies(chat);
  if (!computer) return null;
  return (
    <PackageOfferCard
      api={computer.api}
      agentId={agent.id}
      replies={replies}
      onUnauthorized={onUnauthorized}
    />
  );
}

interface WakesLineProps extends OfferCardProps {
  /** Grows when the stream reports a fired wake or a started task of the agent. */
  signals: number;
}

/**
 * The agent's pending wakes, when the computer API is there. Read again whenever the chat's working
 * flag flips (the turn that registered a wake ended, or the woken task started) and on each wake
 * signal of the stream.
 */
function WakesLine({ conversation, chat, signals }: WakesLineProps) {
  const { computer, agent, onUnauthorized } = conversation;
  if (!computer) return null;
  return (
    <PendingWakes
      api={computer.api}
      agentId={agent.id}
      agentHandle={formatHandle(agent.handle)}
      refreshKey={`${chat.state.working}:${signals}`}
      onUnauthorized={onUnauthorized}
    />
  );
}

/** One line per plan of the conversation's thread that waits on the user, read again when the chat's working flag flips. */
function PlanStrip({ conversation, chat }: OfferCardProps) {
  const { api, agent, onUnauthorized } = conversation;
  return (
    <PlanThreadStrip
      api={api}
      agent={agent}
      threadId={chat.threadId}
      refreshKey={chat.state.working}
      onUnauthorized={onUnauthorized}
    />
  );
}

/** The offer and secret cards (if any), pending wakes, the working status and the composer. */
function renderFooter(
  props: ConversationProps,
  { chat, signals }: ReturnType<typeof useWatchedChat>,
  draft: ComposerDraft | undefined,
) {
  return (
    <>
      <PlanStrip conversation={props} chat={chat} />
      <OfferCard conversation={props} chat={chat} />
      <WakesLine conversation={props} chat={chat} signals={signals} />
      <SecretRequests
        api={props.api}
        agents={props.agents}
        state={chat.state}
        threadId={chat.threadId}
        onUnauthorized={props.onUnauthorized}
      />
      <ConversationFooter
        working={showsWorking(chat.state)}
        composer={composerProps(props, chat, draft)}
      />
    </>
  );
}

/** The chat, with its stream also watched for changes to the agent's pending wakes. */
function useWatchedChat(props: ConversationProps) {
  const { stream, signals } = useWakeSignals(props.stream, props.agent.id);
  const chat = useChat(chatDeps({ ...props, stream }));
  return { chat, signals };
}

/**
 * One agent's thread and composer.
 * @param props - agent, backend, stream and focus targets.
 * @returns the conversation.
 */
export function Conversation(props: ConversationProps) {
  const { agent, agents, focus, reopen } = props;
  const { chat, signals } = useWatchedChat(props);
  useReportMessages(props.onHasMessages, chat.state.turns.length > 0);
  const { draft, pick } = useDraft();
  const handle = formatHandle(agent.handle);
  return (
    <section className="conversation" aria-label={`Conversation with ${handle}`}>
      <SubAgentSignals state={chat.state}>
        <ConversationThread
          agent={agent}
          agents={agents}
          chat={chat}
          focusId={focus?.approvalId}
          focusMessageId={reopen?.messageId}
          onOpenAgentChat={props.onOpenAgentChat}
          onPick={pick}
          reads={readsOf(props.api)}
          greeting={agent.id === props.greetAgentId}
        />
      </SubAgentSignals>
      {renderFooter(props, { chat, signals }, draft)}
    </section>
  );
}
