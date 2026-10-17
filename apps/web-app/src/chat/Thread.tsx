import { useEffect, useRef, type ReactNode } from 'react';
import type { Agent } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { AgentMessageRow } from './AgentMessageRow';
import { ApprovalCard, approvalDomId } from './ApprovalCard';
import { IDLE, type Approvals } from './approvals';
import type { Turn } from './chatState';
import { formatHandle } from './handle';
import { MessageText } from './MessageText';
import { InlineError } from '../states/InlineError';
import { ThreadSkeleton } from './ThreadSkeleton';

/** Props of Thread. */
export interface ThreadProps {
  turns: Turn[];
  agents: Agent[];
  approvals?: Approvals;
  /** Approval to scroll to and focus once its card is rendered. */
  focusId?: string;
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

function timeOf(at: string | undefined): { iso: string; label: string } | undefined {
  const date = at ? new Date(at) : undefined;
  if (!date || Number.isNaN(date.getTime())) return undefined;
  const label = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return { iso: date.toISOString(), label };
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

function AgentTurn({ turn, agents }: { turn: Turn; agents: Agent[] }) {
  const agent = turnAgent(turn, agents);
  return (
    <li className="turn turn-agent">
      {agent && <AgentAvatar agent={agent} />}
      <div className="turn-main">
        <AuthorLine name={authorOf(turn, agents)} at={turn.at} />
        <div className="turn-bubble">
          <MessageText text={turn.text} />
        </div>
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

function StreamingTurn({ agent }: { agent: Pick<Agent, 'id' | 'handle'> }) {
  return (
    <li className="turn turn-agent turn-streaming">
      <AgentAvatar agent={agent} />
      <div className="turn-main">
        <div className="turn-bubble">
          <span className="turn-dots" aria-hidden="true">
            <span className="turn-dot" />
            <span className="turn-dot" />
            <span className="turn-dot" />
          </span>
        </div>
      </div>
    </li>
  );
}

function TurnItem(props: { turns: Turn[]; index: number } & ThreadProps) {
  const { turns, index, agents, onResend, resendDisabled } = props;
  const turn = turns[index];
  if (turn.role === 'user') return <UserTurn turn={turn} />;
  if (turn.role === 'agent') return <AgentTurn turn={turn} agents={agents} />;
  if (turn.role === 'agent-message') return <AgentMessageRow turn={turn} agents={agents} />;
  const previous = previousUserText(turns, index);
  const resend = onResend && previous !== undefined ? () => onResend(previous) : undefined;
  return <ErrorTurn turn={turn} resend={resend} disabled={resendDisabled} />;
}

function ThreadList(props: ThreadProps) {
  const { turns, approvals, agents, streaming } = props;
  return (
    <ol className="thread-list" aria-label="Conversation">
      {turns.map((turn, index) => (
        <TurnItem key={turn.id} {...props} index={index} />
      ))}
      {streaming && <StreamingTurn agent={streaming} />}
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
  const isEmpty = turns.length === 0 && !approvals?.state.approvals.length;
  if (isEmpty && empty) return <>{empty}</>;
  return <ThreadList {...props} />;
}

/**
 * List of message bubbles; failures appear as alert bubbles after the turn they follow.
 * Can instead show a loading skeleton, an inline error or an empty state.
 * @param props - turns, the agents used to label them and optional state props.
 * @returns the thread.
 */
export function Thread(props: ThreadProps) {
  useFocusApproval(props.focusId, props.approvals);
  return (
    <div className="thread">
      <ThreadBody {...props} />
    </div>
  );
}
