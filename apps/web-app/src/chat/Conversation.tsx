import { useEffect, useRef, useState } from 'react';
import type { Agent, Api } from '../api';
import type { StepUpState } from '../auth';
import type { ComputerAccess } from '../computerApi';
import { PreflightCards } from '../gate/PreflightCards';
import type { StreamFactory } from '../stream';
import type { AgentChatLink } from './AgentMessageCard';
import { ChatDropScope } from './ChatDropScope';
import { Composer, type ComposerDraft, type ComposerProps } from './Composer';
import { markOpenChat } from './awayNotice';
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
import { withNotices } from './commands/CommandNotices';
import type { PaneLinks } from './commands/paneContext';
import type { CommandHost } from './commands/useCommandHost';
import { PaneCommandExtras, useChatCommands, type PaneCommands } from './commands/usePaneCommands';
import { commandRunner } from './commands/commandRunner';
import type { Turn } from './chatTypes';
import { ForkActionProvider } from './forkAction';
import { ArchivedChatNotice, GoalChip } from './ThreadMetaBar';
import { ProviderGateNotice, ProviderSetupCard } from '../onboarding/ProviderSetupCard';
import { useProviderGate, type ProviderGate } from '../onboarding/providerGate';
import { archivedChatProps, archivedProps, providerLockProps } from './composerLock';
import { useChat, type Chat, type ChatDeps, type ReopenTarget } from './useChat';
import { useThreadNudges, type RoomHint, type ThreadNudges } from './teammateNudgeSlot';
import { useThreadMeta } from './useThreadMeta';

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

/** Props of Conversation; the PaneLinks (spread in by ChatView) are what slash commands navigate with. */
export interface ConversationProps extends ConversationBaseProps, PaneLinks {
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
  /** Opens the New agent modal with a definition picked; the "Add a teammate" card shows only with it. */
  onNewAgentFrom?: (template: string) => void;
  /** Who per-user choices (the card's "Not now") are stored for: the username. */
  storageScope?: string;
  /** The first-room hint; set while the preset applies. Under 1024px it shows as a card. */
  roomHint?: RoomHint;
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
  /** Slash command notices, shown in the thread (or under the empty state). */
  notices: CommandHost;
  /** A fork's inherited turns, shown muted above the thread's own. */
  forked: Turn[];
  /** The one-time cards: "Add a teammate" and the first-room card. */
  nudges: ThreadNudges;
}

/** The thread's pre-flight cards and empty state, each with the slash command notices. */
function threadSlots(props: ConversationThreadProps, gate: ProviderGate | null) {
  const { agent, chat, onPick, notices } = props;
  const slots = withNotices(notices, {
    preflight: <PreflightCards state={chat.state} />,
    empty: gate ? (
      <ProviderSetupCard onConnect={gate.onConnect} />
    ) : (
      <EmptyChat agent={agent} onPick={onPick} greeting={props.greeting}>
        {props.nudges.roomHint('div')}
      </EmptyChat>
    ),
  });
  return {
    ...slots,
    preflight: (
      <>
        {slots.preflight}
        {props.nudges.teammate}
        {props.nudges.roomHint('li')}
      </>
    ),
  };
}

function ConversationThread(props: ConversationThreadProps) {
  const { agent, agents, chat } = props;
  const { state } = chat;
  const gate = useProviderGate();
  return (
    <Thread
      turns={props.forked.length > 0 ? [...props.forked, ...state.turns] : state.turns}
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
      {...sendProps(chat, gate !== null)}
      {...threadSlots(props, gate)}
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

function sendProps(chat: Chat, gated: boolean) {
  return { onResend: chat.send, resendDisabled: chat.posting || gated };
}

function focusProps({ focusComposer }: ConversationProps) {
  return { focusOnMount: focusComposer };
}

function composerProps(
  props: ConversationProps,
  chat: Chat,
  draft: ComposerDraft | undefined,
  host: CommandHost,
  gated: boolean,
) {
  const handle = formatHandle(props.agent.handle);
  return {
    commands: host.composer,
    busy: chat.posting,
    onSend: chat.send,
    onSendNow: chat.state.pending.length > 0 ? chat.sendNow : undefined,
    attachments: { threadId: chat.threadId, onUnauthorized: props.onUnauthorized },
    draft,
    handle,
    ...focusProps(props),
    ...providerLockProps(gated),
    ...archivedChatProps(chat),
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
interface FooterParts {
  draft: ComposerDraft | undefined;
  commands: PaneCommands;
  /** Grows when the stream reports a fired wake or a started task of the agent. */
  signals: number;
  /** Told whether a secret request of the thread waits for a value. */
  onSecretWaiting: (waiting: boolean) => void;
  /** True while no model provider is connected. */
  gated: boolean;
}

function renderFooter(props: ConversationProps, chat: Chat, parts: FooterParts) {
  const { draft, commands, signals, onSecretWaiting, gated } = parts;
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
        onWaiting={onSecretWaiting}
      />
      <ArchivedChatNotice archived={chat.archived} onNewChat={props.selection?.newChat} />
      {chat.state.turns.length > 0 && <ProviderGateNotice />}
      <ConversationFooter
        working={showsWorking(chat.state)}
        composer={composerProps(props, chat, draft, commands.host, gated)}
      />
      <PaneCommandExtras commands={commands} />
    </>
  );
}

/** Tells the away notices which chat is open, so one for it goes (or never shows). */
function useMarkOpenChat(threadId: string | undefined): void {
  useEffect(() => {
    markOpenChat(threadId ?? '');
    return () => markOpenChat('');
  }, [threadId]);
}

/**
 * The chat with the thread's stored state, the composer draft and the slash commands. A thread
 * stored as archived counts as archived from the start.
 */
function useConversation(props: ConversationProps) {
  const { agent, agents, api } = props;
  const { stream, signals } = useWakeSignals(props.stream, agent.id);
  const live = useChat(chatDeps({ ...props, stream }));
  const meta = useThreadMeta(api, live.threadId);
  const chat = { ...live, archived: live.archived || Boolean(meta.state?.archived_at) };
  useReportMessages(props.onHasMessages, chat.state.turns.length > 0);
  useMarkOpenChat(live.threadId);
  const { draft, pick } = useDraft();
  const { onUnauthorized } = props;
  const onThreadState = meta.setState;
  const args = { agent, agents, api, onUnauthorized, links: props, chat, onThreadState };
  const [secretWaiting, onSecretWaiting] = useState(false);
  const nudges = useThreadNudges({ ...props, chat, secretWaiting });
  const commands = useChatCommands(args);
  return { chat, draft, pick, commands, meta, signals, nudges, onSecretWaiting };
}

type ConversationParts = ReturnType<typeof useConversation>;

interface BodyProps {
  conversation: ConversationProps;
  parts: ConversationParts;
}

/** The thread's props: the chat, a fork's inherited turns and where it was opened at. */
function threadPropsOf({ conversation, parts }: BodyProps): ConversationThreadProps {
  const { agent, agents, focus, reopen, api } = conversation;
  return {
    ...{ agent, agents, chat: parts.chat, onPick: parts.pick, forked: parts.meta.forked },
    focusId: focus?.approvalId,
    focusMessageId: reopen?.messageId,
    onOpenAgentChat: conversation.onOpenAgentChat,
    reads: readsOf(api),
    greeting: agent.id === conversation.greetAgentId,
    notices: parts.commands.host,
    nudges: parts.nudges,
  };
}

/** The goal chip and the thread, whose replies offer 'Fork from here' when /fork is available. */
function ConversationBody(props: BodyProps) {
  const { chat, commands, meta } = props.parts;
  return (
    <>
      <GoalChip goal={meta.state?.goal} />
      <ForkActionProvider forkAt={commandRunner(commands.host, 'fork')}>
        <SubAgentSignals state={chat.state}>
          <ConversationThread {...threadPropsOf(props)} />
        </SubAgentSignals>
      </ForkActionProvider>
    </>
  );
}

/**
 * One agent's thread and composer.
 * @param props - agent, backend, stream and focus targets.
 * @returns the conversation.
 */
export function Conversation(props: ConversationProps) {
  const parts = useConversation(props);
  const { chat, draft, commands, signals, onSecretWaiting } = parts;
  const handle = formatHandle(props.agent.handle);
  const gated = useProviderGate() !== null;
  return (
    <ChatDropScope aria-label={`Conversation with ${handle}`}>
      <ConversationBody conversation={props} parts={parts} />
      {renderFooter(props, chat, { draft, commands, signals, onSecretWaiting, gated })}
    </ChatDropScope>
  );
}
