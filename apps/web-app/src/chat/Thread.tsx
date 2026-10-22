import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Agent } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { agentMessageDomId, AgentMessageCard, type AgentChatLink } from './AgentMessageCard';
import { groupTurns, type ThreadEntry } from './agentMessageGroups';
import { ApprovalCard, approvalDomId } from './ApprovalCard';
import { IDLE, type Approvals } from './approvals';
import { STALLED_ID, isPauseReason, type PendingView, type Turn } from './chatState';
import {
  CANCELLED_TEXT,
  failureCopy,
  thinkingLabel,
  STILL_WORKING_TEXT,
  WAITING_TEXT,
} from './failureCopy';
import { FailureCard, PendingRow } from './PendingTurns';
import { AgentPlaceholderRow, type AgentPlaceholder } from './RoomPlaceholders';
import { roomAnnouncement } from './roomAnnouncement';
import { formatHandle } from './handle';
import { NO_TARGET_TEXT, noteBody } from './noteBody';
import { CopyAnnouncerProvider, useCopyMessage } from './copyAnnouncer';
import { AgentText } from './AgentText';
import { MessageText } from './MessageText';
import { ReplyActions } from './ReplyActions';
import { dayBreaks, type DayLabel } from './dayDivider';
import { timeOf } from './turnTime';
import { entryKey, ScrollChrome, useThreadScrolling } from './ThreadScrollChrome';
import { InlineError } from '../states/InlineError';
import { ThreadSkeleton } from './ThreadSkeleton';

/** Props of Thread. */
export interface ThreadProps {
  turns: Turn[];
  agents: Agent[];
  approvals?: Approvals;
  /** Approval to scroll to and focus once its card is rendered. */
  focusId?: string;
  /** Agent message to scroll to and focus once rendered (expanding a collapsed reply). */
  focusMessageId?: string;
  /** Opens the recipient's conversation at a message (the card's 'View @recipient's chat'). */
  onOpenAgentChat?: (link: AgentChatLink) => void;
  /** Defaults to 'ready'. */
  status?: 'ready' | 'loading' | 'error';
  onRetry?: () => void;
  retrying?: boolean;
  /** Rendered instead of the list when ready with no turns or approvals. */
  empty?: ReactNode;
  /** Defaults to 'Could not load this conversation.'. */
  errorMessage?: string;
  /** Agent whose reply is streaming; shows the typing bubble after the last turn. */
  streaming?: Pick<Agent, 'id' | 'handle'>;
  /** Resends the user text before a failed turn; without it error bubbles show no Retry. */
  onResend?: (text: string) => void;
  /** Disables Retry while a send is in flight. */
  resendDisabled?: boolean;
  /** Phase of the pending turn; shows 'Still working…', the approval wait or the stalled card. */
  pending?: PendingView;
  /** Agent the conversation is with: author of failure cards (none in a room). */
  replyAgent?: Pick<Agent, 'id' | 'handle'>;
  /** A room's placeholders, one per woken agent in a stable order, each with its own phase. */
  agentPending?: AgentPlaceholder[];
  /** Stops waiting for one agent's task (the Cancel of its 'Still working…' row). */
  onCancelTask?: (taskId: string) => void;
  /** Retries a failure card or the stalled card by turn id. */
  onRetryTurn?: (turnId: string) => void;
  /** Stops waiting for the pending turn. */
  onCancel?: () => void;
}

const noop = (): void => undefined;

function useFocusApproval(focusId: string | undefined, approvals: Approvals | undefined): void {
  const done = useRef(false);
  const list = approvals?.state.approvals;
  useEffect(() => {
    if (focusId === undefined || done.current) return;
    const card = document.getElementById(approvalDomId(focusId));
    if (!card) return;
    done.current = true;
    if (typeof card.scrollIntoView === 'function') card.scrollIntoView({ block: 'center' });
    card.focus();
  }, [focusId, list]);
}

function useFocusMessage(focusMessageId: string | undefined, turns: Turn[]): void {
  const done = useRef(false);
  useEffect(() => {
    if (focusMessageId === undefined || done.current) return;
    const message = document.getElementById(agentMessageDomId(focusMessageId));
    if (!message) return;
    done.current = true;
    if (typeof message.scrollIntoView === 'function') message.scrollIntoView({ block: 'center' });
    message.focus();
  }, [focusMessageId, turns]);
}

function authorOf(turn: Turn, agents: Agent[]): string {
  const agent = agents.find((candidate) => candidate.id === turn.agentId);
  return agent ? formatHandle(agent.handle) : 'Agent';
}

function handleOf(agentId: string, agents: Agent[]): string {
  const agent = agents.find((candidate) => candidate.id === agentId);
  return agent ? formatHandle(agent.handle) : 'the agent';
}

function turnAgent(turn: Turn, agents: Agent[]): Pick<Agent, 'id' | 'handle'> | undefined {
  if (turn.role !== 'agent') return undefined;
  const known = agents.find((candidate) => candidate.id === turn.agentId);
  if (known) return known;
  return { id: turn.agentId ?? 'unknown', handle: 'agent' };
}

/** Text of the user turn a failure follows, if any. */
function previousUserText(turns: Turn[], index: number): string | undefined {
  for (let i = index - 1; i >= 0; i -= 1) {
    if (turns[i].role === 'user') return turns[i].text;
  }
  return undefined;
}

function UserTurn({ turn }: { turn: Turn }) {
  return (
    <li className="turn turn-user">
      <div className="turn-bubble">
        <span className="visually-hidden">You: </span>
        <MessageText text={turn.text} />
      </div>
    </li>
  );
}

function NoteTurn({ turn, agents }: { turn: Turn; agents: Agent[] }) {
  const body = noteBody(turn, agents);
  return (
    <li className="turn-note" data-reason={turn.reason || turn.roomEvent || undefined}>
      {body}
    </li>
  );
}

function AuthorLine({ name, at }: { name: string; at?: string }) {
  const time = timeOf(at);
  return (
    <p className="turn-author">
      <span>{name}</span>
      {time && (
        <time className="turn-time" dateTime={time.iso}>
          {time.label}
        </time>
      )}
    </p>
  );
}

function AgentTurn({ turn, agents, latest }: { turn: Turn; agents: Agent[]; latest: boolean }) {
  const agent = turnAgent(turn, agents);
  return (
    <li className="turn turn-agent">
      {agent && <AgentAvatar agent={agent} />}
      <div className="turn-main">
        <AuthorLine name={authorOf(turn, agents)} at={turn.at} />
        <div className="turn-bubble">
          <AgentText text={turn.text} />
        </div>
        <ReplyActions text={turn.text} latest={latest} />
      </div>
    </li>
  );
}

interface ErrorTurnProps {
  turn: Turn;
  /** Sends the previous user text again; undefined hides Retry. */
  resend?: () => void;
  disabled?: boolean;
}

function ErrorTurn({ turn, resend, disabled }: ErrorTurnProps) {
  return (
    <li className="turn turn-error status-error">
      <div className="turn-main">
        <div className="turn-bubble" role="alert">
          <p className="turn-text">{turn.text}</p>
        </div>
        {resend && (
          <p className="turn-meta">
            <button type="button" className="turn-retry" disabled={disabled} onClick={resend}>
              Retry
            </button>
          </p>
        )}
      </div>
    </li>
  );
}

function FailureTurn({ turn, ...props }: { turn: Turn } & ThreadProps) {
  const { agents, replyAgent, onRetryTurn, resendDisabled } = props;
  const known = agents.find((candidate) => candidate.id === turn.agentId);
  return (
    <FailureCard
      kind={turn.code ?? 'unknown'}
      details={{ reason: turn.code ?? 'unknown', at: turn.at, taskId: turn.taskId }}
      agent={known ?? replyAgent}
      retryCount={turn.retryCount ?? 0}
      retryDisabled={resendDisabled}
      onRetry={onRetryTurn ? () => onRetryTurn(turn.id) : undefined}
    />
  );
}

function StalledCard(props: ThreadProps) {
  const { replyAgent, onRetryTurn, onCancel, resendDisabled, pending } = props;
  const [at] = useState(() => new Date().toISOString());
  return (
    <FailureCard
      kind="stalled"
      details={{ reason: 'stalled', at }}
      agent={replyAgent}
      retryCount={pending?.retryCount ?? 0}
      retryDisabled={resendDisabled}
      onRetry={onRetryTurn ? () => onRetryTurn(STALLED_ID) : undefined}
      onStop={onCancel}
    />
  );
}

function PendingEntry(props: ThreadProps) {
  const { streaming, pending, onCancel, agentPending } = props;
  if (agentPending) {
    const rows = agentPending.map((item) => (
      <AgentPlaceholderRow key={item.taskId} item={item} onCancelTask={props.onCancelTask} />
    ));
    return <>{rows}</>;
  }
  if (!streaming) return null;
  if (pending?.phase === 'stalled') return <StalledCard {...props} />;
  return <PendingRow agent={streaming} pending={pending} onCancel={onCancel} />;
}

/** The sentence a screen reader hears for the thread's latest transition, or ''. */
function announcement(props: ThreadProps): string {
  const { streaming, pending, turns, replyAgent, agentPending } = props;
  if (agentPending) return roomAnnouncement(props.turns, props.agents, agentPending);
  const handle = (streaming ?? replyAgent)?.handle;
  const name = handle ? formatHandle(handle) : 'The agent';
  const last = turns[turns.length - 1];
  if (last?.role === 'note' && isPauseReason(last.reason)) return noteBody(last, props.agents);
  if (streaming && pending) {
    if (pending.phase === 'waiting') return WAITING_TEXT;
    if (pending.phase === 'still') return STILL_WORKING_TEXT;
    if (pending.phase === 'stalled') return failureCopy('stalled', name).message;
    return thinkingLabel(name);
  }
  if (last?.role === 'failure') return failureCopy(last.code ?? 'unknown', name).message;
  if (last?.role === 'note' && last.text === CANCELLED_TEXT) return CANCELLED_TEXT;
  if (last?.roomEvent === 'room.no_target') return NO_TARGET_TEXT;
  return '';
}

/**
 * One polite live region per thread: announces each pending/failed/stopped/copy transition once,
 * and the count of new messages that arrived while the view was scrolled up.
 */
function LiveRegion(props: ThreadProps & { newMessages: string }) {
  const copied = useCopyMessage();
  return (
    <div className="visually-hidden" aria-live="polite" aria-atomic="true">
      {announcement(props) || copied || props.newMessages}
    </div>
  );
}

function TurnItem(props: { turns: Turn[]; index: number } & ThreadProps) {
  const { turns, index, agents, onResend, resendDisabled } = props;
  const turn = turns[index];
  if (turn.role === 'user') return <UserTurn turn={turn} />;
  if (turn.role === 'agent') {
    const latest = !turns.slice(index + 1).some((later) => later.role === 'agent');
    return <AgentTurn turn={turn} agents={agents} latest={latest} />;
  }
  if (turn.role === 'note') return <NoteTurn turn={turn} agents={agents} />;
  if (turn.role === 'failure') return <FailureTurn turn={turn} {...props} />;
  const previous = previousUserText(turns, index);
  const resend = onResend && previous !== undefined ? () => onResend(previous) : undefined;
  return <ErrorTurn turn={turn} resend={resend} disabled={resendDisabled} />;
}

function EntryItem({ entry, ...props }: { entry: ThreadEntry } & ThreadProps) {
  if (entry.type === 'turn') return <TurnItem {...props} index={entry.index} />;
  return (
    <AgentMessageCard
      chain={entry.chain}
      agents={props.agents}
      onOpenChat={props.onOpenAgentChat}
      focusMessageId={props.focusMessageId}
    />
  );
}

/** ISO time an entry happened, when it carries one (a chain is stamped by its first message). */
function stampOf(entry: ThreadEntry): string | undefined {
  return entry.type === 'turn' ? entry.turn.at : entry.chain.root.at;
}

function DayDivider({ day }: { day: DayLabel }) {
  return (
    <li className="thread-day">
      <time dateTime={day.key}>{day.label}</time>
    </li>
  );
}

function ApprovalCards({ approvals, agents }: { approvals?: Approvals; agents: Agent[] }) {
  return (
    <>
      {approvals?.state.approvals.map((approval) => (
        <ApprovalCard
          key={approval.id}
          approval={approval}
          ui={approvals.state.ui[approval.id] ?? IDLE}
          handle={handleOf(approval.agentId, agents)}
          onDecide={(approve, always) => approvals.decide(approval, approve, always)}
          onVerify={() => approvals.verify(approval)}
        />
      ))}
    </>
  );
}

function ThreadList(props: ThreadProps) {
  const entries = groupTurns(props.turns);
  const days = dayBreaks(entries.map(stampOf));
  return (
    <ol className="thread-list" aria-label="Conversation">
      {entries.map((entry, index) => {
        const day = days[index];
        return (
          <Fragment key={entryKey(entry)}>
            {day && <DayDivider day={day} />}
            <EntryItem entry={entry} {...props} />
          </Fragment>
        );
      })}
      <PendingEntry {...props} />
      <ApprovalCards approvals={props.approvals} agents={props.agents} />
    </ol>
  );
}

function ThreadBody(props: ThreadProps) {
  const { status = 'ready', errorMessage, onRetry, retrying, empty, turns, approvals } = props;
  if (status === 'loading') return <ThreadSkeleton />;
  if (status === 'error') {
    const message = errorMessage ?? 'Could not load this conversation.';
    return <InlineError message={message} onRetry={onRetry ?? noop} retrying={retrying} />;
  }
  const live = Boolean(approvals?.state.approvals.length || props.agentPending?.length);
  const isEmpty = turns.length === 0 && !live;
  if (isEmpty && empty) return <>{empty}</>;
  return <ThreadList {...props} />;
}

/**
 * List of message bubbles; failures appear as alert bubbles after the turn they follow.
 * Can instead show a loading skeleton, an inline error or an empty state. Opens at the latest
 * message, follows new entries while the view is at the bottom and otherwise offers a
 * new-messages pill or a Jump to latest button.
 * @param props - turns, the agents used to label them and optional state props.
 * @returns the thread.
 */
export function Thread(props: ThreadProps) {
  useFocusApproval(props.focusId, props.approvals);
  useFocusMessage(props.focusMessageId, props.turns);
  const ready = (props.status ?? 'ready') === 'ready';
  const scroll = useThreadScrolling(props);
  return (
    <div className="thread-frame">
      <div
        className="thread"
        role="region"
        aria-label="Chat history"
        // The scroll region is focusable so the keyboard can scroll it.
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        ref={scroll.ref}
        onScroll={scroll.onScroll}
      >
        <CopyAnnouncerProvider>
          {ready && <LiveRegion {...props} newMessages={scroll.announcement} />}
          <ThreadBody {...props} />
        </CopyAnnouncerProvider>
      </div>
      {ready && <ScrollChrome scroll={scroll} />}
    </div>
  );
}
