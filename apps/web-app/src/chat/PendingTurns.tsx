import { useId, useState, type ReactNode } from 'react';
import type { AliveStatus } from '@magnet/runtime-contracts';
import type { Agent } from '../api';
import { SETTINGS_BASE } from '../settings/settingsRoutes';
import { settingsHref } from '../settings/useSettingsRoute';
import { AgentAvatar } from './AgentAvatar';
import { pendingMarkState } from './pendingMark';
import type { PendingView } from './chatState';
import {
  STILL_FAILING_AFTER,
  STILL_FAILING_TEXT,
  QUEUED_TEXT,
  QUESTION_WAIT_TEXT,
  queuedBehindQuestionText,
  STILL_WORKING_TEXT,
  WAITING_TEXT,
  failureCardClass,
  failureCopy,
  pausedText,
  statusText,
  thinkingLabel,
  type FailureAction,
  type OutcomeKind,
} from './failureCopy';
import { formatHandle } from './handle';
import { STILL_STOPPING_TEXT, STOPPING_TEXT, type StopPhase } from './stopState';
import type { TaskStatusResponse } from '@magnet/api-contract';
import { AskStatus } from './StatusSnapshot';
import { TaskSubAgents } from './TaskSubAgents';
import { ToolProgressList } from './ToolProgressList';
import { timeOf } from './turnTime';

type ReplyAgent = Pick<Agent, 'id' | 'handle'>;

const PROVIDERS_HREF = settingsHref('account', 'model-providers');
const AGENT_BUDGET_HREF = `${SETTINGS_BASE}#agent-budget`;

export interface FailureDetails {
  reason: OutcomeKind;
  at?: string;
  taskId?: string;
  eventId?: string;
  upstreamStatus?: number;
  message?: string;
}

export interface FailureCardProps {
  kind: OutcomeKind;
  details: FailureDetails;
  agent?: ReplyAgent;
  retryCount: number;
  retryDisabled?: boolean;
  retryLabel?: string;
  onRetry?: () => void;
  onStop?: () => void;
}

function detailLines(details: FailureDetails): { label: string; value: string }[] {
  const time = timeOf(details.at);
  const lines: { label: string; value: string }[] = [{ label: 'Reason', value: details.reason }];
  if (details.upstreamStatus !== undefined) {
    lines.push({ label: 'Upstream status', value: String(details.upstreamStatus) });
  }
  if (details.message) lines.push({ label: 'Message', value: details.message });
  if (time) lines.push({ label: 'Time', value: time.label });
  const id = details.taskId ?? details.eventId;
  if (id) lines.push({ label: 'ID', value: id });
  return lines;
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    if (!clipboard) return;
    clipboard
      .writeText(text)
      .then(() => setCopied(true))
      .catch(() => undefined);
  };
  return (
    <button type="button" className="pending-link" onClick={copy}>
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

function DetailsPanel({ id, details }: { id: string; details: FailureDetails }) {
  const lines = detailLines(details);
  const text = lines.map((line) => `${line.label}: ${line.value}`).join('\n');
  return (
    <div id={id} className="failure-details">
      <dl className="failure-details-list">
        {lines.map((line) => (
          <div key={line.label} className="failure-details-row">
            <dt>{line.label}</dt>
            <dd>{line.value}</dd>
          </div>
        ))}
      </dl>
      <CopyButton text={text} />
    </div>
  );
}

type RetryProps = Pick<FailureCardProps, 'onRetry' | 'retryDisabled' | 'retryLabel'>;

function SettingsLink({ href, label }: { href: string; label: string }) {
  return (
    <a className="failure-retry" href={href}>
      {label}
    </a>
  );
}

function RetryAction(props: RetryProps & { action: FailureAction }) {
  const { action, retryDisabled, onRetry, retryLabel } = props;
  if (action === 'agent-budget')
    return <SettingsLink href={AGENT_BUDGET_HREF} label="Budget settings" />;
  if (action === 'settings') return <SettingsLink href={PROVIDERS_HREF} label="Settings" />;
  if (action === 'none' || !onRetry) return null;
  return (
    <button
      type="button"
      className="failure-retry"
      aria-label={retryLabel}
      disabled={retryDisabled}
      onClick={onRetry}
    >
      Retry
    </button>
  );
}

function StopButton({ onStop }: { onStop: () => void }) {
  return (
    <button type="button" className="pending-link" onClick={onStop}>
      Stop waiting
    </button>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      className={open ? 'failure-chevron failure-chevron-open' : 'failure-chevron'}
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M6 3.5 10.5 8 6 12.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function DetailsToggle(props: { open: boolean; panelId: string; onToggle: () => void }) {
  const { open, panelId, onToggle } = props;
  return (
    <button
      type="button"
      className="pending-link failure-toggle"
      aria-expanded={open}
      aria-controls={panelId}
      onClick={onToggle}
    >
      <Chevron open={open} />
      Details
    </button>
  );
}

function CardActions(props: FailureCardProps & { action: FailureAction; panelId: string }) {
  const { action, onStop, panelId } = props;
  const [open, setOpen] = useState(false);
  return (
    <>
      <div className="failure-actions">
        <RetryAction {...props} action={action} />
        <DetailsToggle open={open} panelId={panelId} onToggle={() => setOpen(!open)} />
        {onStop && <StopButton onStop={onStop} />}
      </div>
      {open && <DetailsPanel id={panelId} details={props.details} />}
    </>
  );
}

function FailureIcon() {
  return (
    <svg className="failure-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M8 4.5v4.2M8 11v.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

export function FailureCard(props: FailureCardProps) {
  const { kind, agent, retryCount } = props;
  const titleId = useId();
  const copy = failureCopy(kind, agent ? formatHandle(agent.handle) : 'The agent', props.details);
  return (
    <li className="turn turn-agent turn-failure">
      {agent && <AgentAvatar agent={agent} />}
      <div className="turn-main">
        <div className={failureCardClass(kind)} role="group" aria-labelledby={titleId}>
          <p id={titleId} className="failure-title">
            <FailureIcon />
            {copy.message}
          </p>
          {copy.hint && <p className="failure-body">{copy.hint}</p>}
          {copy.action === 'retry' && retryCount >= STILL_FAILING_AFTER && (
            <p className="failure-body">{STILL_FAILING_TEXT}</p>
          )}
          <CardActions {...props} action={copy.action} panelId={`${titleId}-details`} />
        </div>
        <TaskSubAgents taskId={props.details.taskId} pending={kind === 'stalled'} />
      </div>
    </li>
  );
}

function TypingDots({ label }: { label: string }) {
  return (
    <span className="turn-dots" role="img" aria-label={label}>
      <span className="turn-dot" aria-hidden="true" />
      <span className="turn-dot" aria-hidden="true" />
      <span className="turn-dot" aria-hidden="true" />
    </span>
  );
}

export interface PendingRowProps {
  agent: ReplyAgent;
  pending?: PendingView;
  onCancel?: () => void;
  taskId?: string;
  onAskStatus?: (taskId: string) => Promise<TaskStatusResponse>;
  extra?: ReactNode;
}

function StopControl({ handle, onCancel }: { handle: string; onCancel: () => void }) {
  return (
    <button
      type="button"
      className="pending-link pending-cancel"
      aria-label={`Stop ${handle}`}
      onClick={onCancel}
    >
      Stop
    </button>
  );
}

function WorkingStatus(props: {
  still: boolean;
  status?: AliveStatus;
  handle: string;
  onCancel?: () => void;
}) {
  const { still, status, handle, onCancel } = props;
  const text = status ? statusText(status) : still ? STILL_WORKING_TEXT : undefined;
  if (!text && !onCancel) return null;
  return (
    <p className="pending-text">
      {text && <span>{text}</span>}
      {onCancel && <StopControl handle={handle} onCancel={onCancel} />}
    </p>
  );
}

function Stopping({ stop }: { stop: StopPhase }) {
  return (
    <p className="pending-text pending-stopping" role="status">
      {stop === 'still' ? STILL_STOPPING_TEXT : STOPPING_TEXT}
    </p>
  );
}

function Queued(props: { handle: string; text?: string; onCancel?: () => void }) {
  return (
    <p className="pending-text" role="status">
      <span>{props.text ?? QUEUED_TEXT}</span>
      {props.onCancel && <StopControl handle={props.handle} onCancel={props.onCancel} />}
    </p>
  );
}

function PendingStatus({ agent, pending, onCancel }: PendingRowProps) {
  const phase = pending?.phase ?? 'thinking';
  if ((phase === 'queued' || phase === 'queued-question') && !pending?.stop) {
    const handle = formatHandle(agent.handle);
    const text = phase === 'queued' ? undefined : queuedBehindQuestionText(handle);
    return <Queued handle={handle} text={text} onCancel={onCancel} />;
  }
  if (phase === 'question' && !pending?.stop)
    return <p className="pending-text">{QUESTION_WAIT_TEXT}</p>;
  if (phase === 'waiting' && !pending?.stop) return <p className="pending-text">{WAITING_TEXT}</p>;
  if (phase === 'paused' && pending?.pausedSince !== undefined && !pending.stop) {
    return <p className="pending-text">{pausedText(pending.pausedSince)}</p>;
  }
  return <ThinkingStatus agent={agent} pending={pending} onCancel={onCancel} />;
}

function ThinkingStatus({ agent, pending, onCancel }: PendingRowProps) {
  const phase = pending?.phase ?? 'thinking';
  return (
    <>
      <div className="turn-bubble">
        <TypingDots label={thinkingLabel(formatHandle(agent.handle))} />
      </div>
      {pending?.stop && <Stopping stop={pending.stop} />}
      {!pending?.stop && (
        <WorkingStatus
          still={phase === 'still'}
          status={pending?.status}
          handle={formatHandle(agent.handle)}
          onCancel={onCancel}
        />
      )}
    </>
  );
}

function PendingAsk({ agent, pending, taskId, onAskStatus }: PendingRowProps) {
  const askId = taskId ?? pending?.askTaskId;
  const queued = pending?.phase === 'queued' && askId !== undefined && onAskStatus !== undefined;
  const working = pending?.phase === 'thinking' || pending?.phase === 'still';
  if (!pending || pending.stop || !(working || queued)) return null;
  return (
    <AskStatus
      facts={pending.facts}
      taskId={askId}
      fetchStatus={onAskStatus}
      queued={queued}
      handle={formatHandle(agent.handle)}
    />
  );
}

export function PendingRow(props: PendingRowProps) {
  const { agent, pending } = props;
  return (
    <li className="turn turn-agent turn-streaming">
      <AgentAvatar agent={agent} state={pendingMarkState(pending)} />
      <div className="turn-main">
        <PendingStatus {...props} />
        {props.extra}
        <PendingAsk {...props} />
        <ToolProgressList tools={pending?.tools} />
        <TaskSubAgents taskId={props.taskId} pending />
      </div>
    </li>
  );
}
