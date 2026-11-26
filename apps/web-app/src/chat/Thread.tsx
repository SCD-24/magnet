import type { TaskStatusResponse } from '@magnet/api-contract';
import { Fragment, useState, type ReactNode } from 'react';
import type { Agent } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { agentMessageDomId, AgentMessageCard, type AgentChatLink } from './AgentMessageCard';
import { groupTurns, type ThreadEntry } from './agentMessageGroups';
import { stampOf } from './chainTaskId';
import { ApprovalCards } from './ApprovalCards';
import type { Approvals } from './approvals';
import { QuestionCards } from './QuestionCards';
import type { Questions } from './questions';
import {
  previousUser,
  resendArgs,
  STALLED_ID,
  votableTask,
  type PendingView,
  type TaskVerdict,
  type Turn,
} from './chatState';
import { isContinuablePause } from './droppedNotes';
import { STOP_ERROR_REASON } from './stopState';
import { FailureCard, PendingRow } from './PendingTurns';
import {
  PauseContinue,
  pauseNoteDomId,
  usePauseResume,
  type PauseControl,
  type ResumePause,
} from './PauseContinue';
import { AgentPlaceholderRow, type AgentPlaceholder } from './RoomPlaceholders';
import { threadAnnouncement } from './roomAnnouncement';
import { formatHandle } from './handle';
import { noteBody } from './noteBody';
import { CopyAnnouncerProvider, useCopyMessage } from './copyAnnouncer';
import { UserTurn } from './UserTurn';
import { ReplyActions } from './ReplyActions';
import { AgentReplyBody } from './RoutineLine';
import { FailureTurnWithMarkers, ReplyMarkers } from './ReplyMarkers';
import { ReplySubAgents } from './TaskSubAgents';
import { dayBreaks, type DayLabel } from './dayDivider';
import { timeOf } from './turnTime';
import { entryKey, ScrollChrome, useThreadScrolling } from './ThreadScrollChrome';
import type { ThreadScroll } from './useThreadScroll';
import { OriginBadge } from '../gate/OriginBadge';
import { SkipAllBanner } from '../gate/SkipAllBanner';
import { InlineError } from '../states/InlineError';
import { ThreadSkeleton } from './ThreadSkeleton';
import { PreviousPagesControl } from './PreviousPagesControl';
import { ScrollAnchor } from './ScrollAnchor';
import { useAnnouncedTurns } from './useAnnouncedTurns';
import { useFocusApproval, useFocusMessage } from './useThreadFocus';
import type { PreviousPages } from './useThreadHistory';

/** Props of Thread. */
export interface ThreadProps {
  turns: Turn[];
  agents: Agent[];
  approvals?: Approvals;
  /** Questions agents asked; each shows as an option card after the approvals. */
  questions?: Questions;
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
  /** The older history: while some is left, a button above the messages loads the previous page. */
  previous?: PreviousPages;
  /** Rendered instead of the list when ready with no turns or approvals. */
  empty?: ReactNode;
  /** Defaults to 'Could not load this conversation.'. */
  errorMessage?: string;
  /** Agent whose reply is streaming; shows the typing bubble after the last turn. */
  streaming?: Pick<Agent, 'id' | 'handle'>;
  /** Resends the user text before a failed turn; without it error bubbles show no Retry. */
  onResend?: (text: string, attachments?: Turn['attachments']) => void;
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
  /** Resumes a room's hop_limit pause (its notes' Continue); unset outside an active room. */
  onResumePause?: ResumePause;
  /** The pre-flight cards of this thread, as list items. */
  preflight?: ReactNode;
  /** Reads a task's status from the server, for 'Ask for status' (needed while a message is queued). */
  onAskStatus?: (taskId: string) => Promise<TaskStatusResponse>;
  /** Casts a thumbs verdict on a finished task and resolves the stored one; thumbs show only with it. */
  onVote?: (taskId: string, verdict: TaskVerdict) => Promise<TaskVerdict>;
}

/** The props the thread renders from: the turns with resumed pauses, and their Continue control. */
type ThreadView = ThreadProps & { pause?: PauseControl };

const noop = (): void => undefined;

function authorOf(turn: Turn, agents: Agent[]): string {
  const agent = agents.find((candidate) => candidate.id === turn.agentId);
  return agent ? formatHandle(agent.handle) : 'Agent';
}

function turnAgent(turn: Turn, agents: Agent[]): Pick<Agent, 'id' | 'handle'> | undefined {
  if (turn.role !== 'agent') return undefined;
  const known = agents.find((candidate) => candidate.id === turn.agentId);
  if (known) return known;
  return { id: turn.agentId ?? 'unknown', handle: 'agent' };
}

function NoteTurn({ turn, agents, pause }: { turn: Turn; agents: Agent[]; pause?: PauseControl }) {
  const body = noteBody(turn, agents);
  const continues = pause !== undefined && isContinuablePause(turn);
  return (
    <>
      <li
        className="turn-note"
        id={continues ? pauseNoteDomId(turn) : undefined}
        data-reason={turn.reason || turn.roomEvent || undefined}
      >
        {body}
      </li>
      {continues && <PauseContinue turn={turn} agents={agents} control={pause} />}
    </>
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

type AgentTurnProps = ThreadProps & { index: number };

function AgentActions({ turns, index, onVote }: Omit<AgentTurnProps, 'agents'>) {
  const turn = turns[index];
  const taskId = votableTask(turns, index);
  const vote = onVote && taskId ? (verdict: TaskVerdict) => onVote(taskId, verdict) : undefined;
  const latest = !turns.slice(index + 1).some((later) => later.role === 'agent');
  return (
    <ReplyActions
      text={turn.text}
      latest={latest}
      taskId={vote ? taskId : undefined}
      finished={turn.finished}
      verdict={turn.verdict}
      onVote={vote}
    />
  );
}

function AgentTurn(props: AgentTurnProps) {
  const { turns, index, agents } = props;
  const turn = turns[index];
  const agent = turnAgent(turn, agents);
  return (
    <li className="turn turn-agent" id={agentMessageDomId(turn.id)} tabIndex={-1}>
      {agent && <AgentAvatar agent={agent} />}
      <div className="turn-main">
        <AuthorLine name={authorOf(turn, agents)} at={turn.at} />
        <AgentReplyBody turn={turn} onOpenAgentChat={props.onOpenAgentChat} />
        <OriginBadge origin={turn.origin} />
        <ReplyMarkers turn={turn} />
        <ReplySubAgents turns={turns} index={index} />
        <AgentActions {...props} />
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
      <AgentPlaceholderRow
        key={item.taskId}
        item={item}
        onCancelTask={props.onCancelTask}
        onAskStatus={props.onAskStatus}
      />
    ));
    return <>{rows}</>;
  }
  if (!streaming) return null;
  if (pending?.phase === 'stalled' && !pending.stop) return <StalledCard {...props} />;
  return (
    <PendingRow
      agent={streaming}
      pending={pending}
      onCancel={onCancel}
      onAskStatus={props.onAskStatus}
    />
  );
}

/**
 * One polite live region per thread: announces each pending/failed/stopped/copy transition once,
 * and the count of new messages that arrived while the view was scrolled up.
 */
function LiveRegion(props: ThreadProps & { newMessages: string }) {
  const copied = useCopyMessage();
  return (
    <div className="visually-hidden" aria-live="polite" aria-atomic="true">
      {threadAnnouncement(props) || copied || props.newMessages}
    </div>
  );
}

function TurnItem(props: { turns: Turn[]; index: number } & ThreadView) {
  const { turns, index, agents, onResend, resendDisabled } = props;
  const turn = turns[index];
  if (turn.role === 'user') return <UserTurn turn={turn} />;
  if (turn.role === 'agent') {
    return <AgentTurn {...props} />;
  }
  if (turn.role === 'note') return <NoteTurn turn={turn} agents={agents} pause={props.pause} />;
  if (turn.role === 'failure') return <FailureTurnWithMarkers turn={turn} {...props} />;
  const previous = previousUser(turns, index);
  const resendable = onResend && previous && turn.reason !== STOP_ERROR_REASON;
  const resend = resendable ? () => onResend(...resendArgs(previous)) : undefined;
  return <ErrorTurn turn={turn} resend={resend} disabled={resendDisabled} />;
}

function EntryItem({ entry, ...props }: { entry: ThreadEntry } & ThreadView) {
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

function DayDivider({ day }: { day: DayLabel }) {
  return (
    <li className="thread-day">
      <time dateTime={day.key}>{day.label}</time>
    </li>
  );
}

function ThreadList(props: ThreadView) {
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
      <QuestionCards questions={props.questions} agents={props.agents} />
      {props.preflight}
    </ol>
  );
}

function ThreadBody(props: ThreadView) {
  const { status = 'ready', errorMessage, onRetry, retrying, empty, turns, approvals } = props;
  if (status === 'loading') return <ThreadSkeleton />;
  if (status === 'error') {
    const message = errorMessage ?? 'Could not load this conversation.';
    return <InlineError message={message} onRetry={onRetry ?? noop} retrying={retrying} />;
  }
  const asked = props.questions?.state.questions.length;
  const live = Boolean(approvals?.state.approvals.length || asked || props.agentPending?.length);
  const isEmpty = turns.length === 0 && !live;
  if (isEmpty && empty) return <>{empty}</>;
  return <ThreadList {...props} />;
}

/** The props with each pause resumed through Continue shown resumed, and the Continue control. */
function useThreadView(props: ThreadProps): ThreadView {
  const resumes = usePauseResume(props.turns, props.onResumePause);
  useFocusApproval(props.focusId, props.approvals);
  useFocusMessage(props.focusMessageId, resumes.turns);
  return { ...props, turns: resumes.turns, pause: resumes.control };
}

/** The scroll region's content: the live region, the Load previous control and the list. */
function ThreadContent({ view, scroll }: { view: ThreadView; scroll: ThreadScroll }) {
  const ready = (view.status ?? 'ready') === 'ready';
  const { previous } = view;
  const announced = useAnnouncedTurns(view.turns, previous?.status === 'loading');
  return (
    <CopyAnnouncerProvider>
      {ready && <LiveRegion {...view} turns={announced} newMessages={scroll.announcement} />}
      <ScrollAnchor scroller={scroll.ref} previous={previous}>
        {ready && previous?.hasPrevious && <PreviousPagesControl previous={previous} />}
        <ThreadBody {...view} />
      </ScrollAnchor>
    </CopyAnnouncerProvider>
  );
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
  const view = useThreadView(props);
  const ready = (view.status ?? 'ready') === 'ready';
  const scroll = useThreadScrolling(view);
  return (
    <div className="thread-frame">
      <SkipAllBanner agentId={props.replyAgent?.id} />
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
        <ThreadContent view={view} scroll={scroll} />
      </div>
      {ready && <ScrollChrome scroll={scroll} />}
    </div>
  );
}
