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
import { ArchivedChatNotice, ThreadMetaBar } from './ThreadMetaBar';
import { ProviderGateNotice, ProviderSetupCard } from '../onboarding/ProviderSetupCard';
import { useProviderGate, type ProviderGate } from '../onboarding/providerGate';
import { archivedChatProps, archivedProps, providerLockProps } from './composerLock';
import { useChat, type Chat, type ChatDeps, type ReopenTarget } from './useChat';
import { useThreadNudges, type RoomHint, type ThreadNudges } from './teammateNudgeSlot';
import { useThreadMeta } from './useThreadMeta';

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

export interface ConversationProps extends ConversationBaseProps, PaneLinks {
  agent: Agent;
  reopen?: ReopenTarget;
  onOpenAgentChat: (link: AgentChatLink) => void;
  greetAgentId?: string;
  fresh?: boolean;
  onHasMessages?: (has: boolean) => void;
  computer?: ComputerAccess;
  onNewAgentFrom?: (template: string) => void;
  storageScope?: string;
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
  onUnauthorized: () => void;
  onPick: (text: string) => void;
  greeting?: boolean;
  reads: Pick<ThreadProps, 'onVote' | 'onAskStatus'>;
  notices: CommandHost;
  forked: Turn[];
  nudges: ThreadNudges;
}

function threadSlots(props: ConversationThreadProps, gate: ProviderGate | null) {
  const { agent, chat, onPick, notices } = props;
  const slots = withNotices(notices, {
    preflight: <PreflightCards state={chat.state} onUnauthorized={props.onUnauthorized} />,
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

function useReportMessages(report: ((has: boolean) => void) | undefined, has: boolean): void {
  useEffect(() => {
    report?.(has);
  }, [report, has]);
}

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
  signals: number;
}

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

interface FooterParts {
  draft: ComposerDraft | undefined;
  commands: PaneCommands;
  signals: number;
  onSecretWaiting: (waiting: boolean) => void;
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

function useMarkOpenChat(threadId: string | undefined): void {
  useEffect(() => {
    markOpenChat(threadId ?? '');
    return () => markOpenChat('');
  }, [threadId]);
}

function useConversation(props: ConversationProps) {
  const { agent, agents, api } = props;
  const { stream, signals } = useWakeSignals(props.stream, agent.id);
  const live = useChat(chatDeps({ ...props, stream }));
  const meta = useThreadMeta(api, live.threadId, props.onUnauthorized);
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

function threadPropsOf({ conversation, parts }: BodyProps): ConversationThreadProps {
  const { agent, agents, focus, reopen, api } = conversation;
  return {
    ...{ agent, agents, chat: parts.chat, onPick: parts.pick, forked: parts.meta.forked },
    focusId: focus?.approvalId,
    focusMessageId: reopen?.messageId,
    onOpenAgentChat: conversation.onOpenAgentChat,
    onUnauthorized: conversation.onUnauthorized,
    reads: readsOf(api),
    greeting: agent.id === conversation.greetAgentId,
    notices: parts.commands.host,
    nudges: parts.nudges,
  };
}

function ConversationBody(props: BodyProps) {
  const { chat, commands, meta } = props.parts;
  const { agents, api } = props.conversation;
  return (
    <>
      <ThreadMetaBar
        {...{
          api,
          agents,
          scope: 'chat',
          threadId: chat.threadId,
          goal: meta.state?.goal,
          working: chat.state.working,
        }}
      />
      <ForkActionProvider forkAt={commandRunner(commands.host, 'fork')}>
        <SubAgentSignals state={chat.state}>
          <ConversationThread {...threadPropsOf(props)} />
        </SubAgentSignals>
      </ForkActionProvider>
    </>
  );
}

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
