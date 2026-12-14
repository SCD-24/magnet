import { useState } from 'react';
import type { Approval } from '../api';
import type { PrAnswer } from '../approvalTypes';
import { useGate } from '../gate/GateContext';
import type { CardUi } from './approvals';
import { OriginLine } from './OriginLine';
import { approveWith, type Decide } from './prAnswer';
import { PrApprovalNote } from './PrApprovalNote';
import { formatRelative } from './relativeTime';

/** Rows of arguments shown before the rest collapses. */
export const MAX_ARGUMENT_ROWS = 12;
const JSON_INDENT = 2;
const RULE_ERROR_NOTE =
  "Approved once. Always allow couldn't be saved, so you'll be asked again next time.";
const PENDING_TITLE = 'Needs your approval';
const NOT_CONVERTIBLE_TEXT = "This action can't be always-allowed; you'll be asked each time.";
const AGENT_MESSAGE_TOOL_REF = 'magnet.send_agent_message';
const START_PROGRAM_TOOL_REF = /^computer@\d+:start_program$/;
const DESKTOP_PROGRAM_TEXT = 'This program can use your desktop.';
const AGENT_HANDOFF_TEXT =
  "Agent hand-offs can't be always-allowed; in a room, one approval covers the rest of that conversation.";
const EXPIRED_TEXT = 'This request expired. Ask the agent to try again.';

const RISK_WORDS: Record<string, string> = {
  read: 'Reads data',
  write_reversible: 'Changes data (can be undone)',
  write_irreversible: 'Changes data (cannot be undone)',
  spend: 'Spends money',
};

/**
 * DOM id of an approval card, used to focus it from a deep link.
 * @param approvalId - the approval id.
 * @returns the element id.
 */
export function approvalDomId(approvalId: string): string {
  return `approval-${approvalId}`;
}

/** DOM id of the title of an approval card. */
export function titleDomId(approvalId: string): string {
  return `${approvalDomId(approvalId)}-title`;
}

/** DOM id of the one-line summary of an approval, which names it for its buttons. */
export function summaryDomId(approvalId: string): string {
  return `${approvalDomId(approvalId)}-summary`;
}

/** Props of ApprovalCard. */
export interface ApprovalCardProps {
  approval: Approval;
  ui: CardUi;
  /** Agent handle including the leading @. */
  handle: string;
  /** What to show for the destination instead of `action.destination`, e.g. `@bob` for `agent:<id>`. */
  destination?: string;
  onDecide: Decide;
  onVerify: () => void;
  /** Removes the card; offered only when it stays because its always-allow rule failed to save. */
  onDismiss?: () => void;
  /** Current time in ms; injectable for tests. */
  now?: number;
}

function ArgumentValue({ value }: { value: unknown }) {
  if (value !== null && typeof value === 'object') {
    return <pre className="approval-pre">{JSON.stringify(value, null, JSON_INDENT)}</pre>;
  }
  return <>{String(value)}</>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function usesDesktop({ toolRef, arguments: args }: Approval['action']): boolean {
  return START_PROGRAM_TOOL_REF.test(toolRef) && isPlainObject(args) && args.desktop === true;
}

/** The arguments of an action as plain text: React text nodes and JSON, never markup or links. */
export function Arguments({ args }: { args: unknown }) {
  if (!isPlainObject(args)) {
    return <pre className="approval-pre">{JSON.stringify(args, null, JSON_INDENT)}</pre>;
  }
  return <ArgumentRows args={args} />;
}

function ArgumentRows({ args }: { args: Record<string, unknown> }) {
  const [open, setOpen] = useState(false);
  const entries = Object.entries(args);
  const shown = open ? entries : entries.slice(0, MAX_ARGUMENT_ROWS);
  return (
    <>
      <dl className="approval-args">
        {shown.map(([key, value]) => (
          <div key={key} className="approval-arg">
            <dt>{key}</dt>
            <dd>
              <ArgumentValue value={value} />
            </dd>
          </div>
        ))}
      </dl>
      {!open && entries.length > MAX_ARGUMENT_ROWS && (
        <button type="button" className="button" onClick={() => setOpen(true)}>
          Show all arguments
        </button>
      )}
    </>
  );
}

/** The status sentence of a card state. */
export function statusText(ui: CardUi): string {
  if (ui.phase === 'step_up_required') return "Confirm it's you to approve this action";
  if (ui.phase === 'verified') return 'Verified. You can approve now.';
  if (ui.phase === 'error') return ui.reason ?? '';
  if (ui.phase !== 'resolved') return '';
  if (ui.outcome === 'approved') return 'Approved';
  if (ui.outcome === 'denied') return 'Denied';
  return ui.outcome === 'expired' ? EXPIRED_TEXT : 'Already decided';
}

// The Guard sends machine codes (e.g. "not_convertible") as well as human sentences; only a
// sentence (contains whitespace) is shown as written.
function notConvertibleText(approval: Approval): string {
  if (approval.action.toolRef === AGENT_MESSAGE_TOOL_REF) return AGENT_HANDOFF_TEXT;
  const reason = approval.notConvertibleReason?.trim() ?? '';
  return /\s/.test(reason) ? reason : NOT_CONVERTIBLE_TEXT;
}

const RESOLVED_TITLES: Record<NonNullable<CardUi['outcome']>, string> = {
  approved: 'Approved',
  denied: 'Denied',
  expired: 'Expired',
  decided: 'Already decided',
};

/** The title of a card state. */
export function titleText(ui: CardUi): string {
  if (ui.phase !== 'resolved' || !ui.outcome) return PENDING_TITLE;
  return RESOLVED_TITLES[ui.outcome];
}

interface LabelIds {
  titleId: string;
  summaryId: string;
}

interface ActionsProps extends LabelIds {
  approval: Approval;
  ui: CardUi;
  handle: string;
  onDecide: ApprovalCardProps['onDecide'];
  onVerify: () => void;
}

interface ChoiceProps {
  busy: boolean;
  summaryId: string;
  onClick: () => void;
}

function ApproveButton({ busy, summaryId, onClick }: ChoiceProps) {
  return (
    <button
      type="button"
      className="button button-primary"
      disabled={busy}
      aria-describedby={summaryId}
      onClick={onClick}
    >
      {busy ? 'Approving…' : 'Approve'}
    </button>
  );
}

function DenyButton({ busy, summaryId, onClick }: ChoiceProps) {
  return (
    <button
      type="button"
      className="button button-deny"
      disabled={busy}
      aria-describedby={summaryId}
      onClick={onClick}
    >
      Deny
    </button>
  );
}

interface AlwaysProps {
  handle: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}

function AlwaysAllow({ handle, checked, disabled, onChange }: AlwaysProps) {
  return (
    <label className="approval-always">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      Always allow this for {handle}
    </label>
  );
}

interface DecideProps extends LabelIds {
  approval: Approval;
  busy: boolean;
  handle: string;
  onDecide: ApprovalCardProps['onDecide'];
}

function DecideControls({ approval, busy, handle, onDecide, titleId, summaryId }: DecideProps) {
  const [always, setAlways] = useState(false);
  const [answer, setAnswer] = useState<PrAnswer>('ask');
  const { convertible } = approval;
  return (
    <div className="approval-actions" role="group" aria-labelledby={titleId}>
      <PrApprovalNote approval={approval} value={answer} disabled={busy} onChange={setAnswer} />
      <ApproveButton
        busy={busy}
        summaryId={summaryId}
        onClick={() => approveWith(onDecide, approval, always, answer)}
      />
      <DenyButton busy={busy} summaryId={summaryId} onClick={() => onDecide(false, false)} />
      {convertible === false ? (
        <p className="approval-always">{notConvertibleText(approval)}</p>
      ) : (
        <AlwaysAllow handle={handle} checked={always} disabled={busy} onChange={setAlways} />
      )}
    </div>
  );
}

/** The step-up button, described by the action summary. */
export function VerifyButton({ summaryId, onVerify }: { summaryId: string; onVerify: () => void }) {
  return (
    <button
      type="button"
      className="button button-primary"
      aria-describedby={summaryId}
      onClick={onVerify}
    >
      Verify and approve
    </button>
  );
}

function Actions({ approval, ui, handle, onDecide, onVerify, titleId, summaryId }: ActionsProps) {
  if (ui.phase === 'resolved') return null;
  if (ui.phase === 'step_up_required') {
    return (
      <div className="approval-actions" role="group" aria-labelledby={titleId}>
        <VerifyButton summaryId={summaryId} onVerify={onVerify} />
        <DenyButton busy={false} summaryId={summaryId} onClick={() => onDecide(false, false)} />
      </div>
    );
  }
  return (
    <DecideControls
      approval={approval}
      busy={ui.phase === 'submitting'}
      handle={handle}
      onDecide={onDecide}
      titleId={titleId}
      summaryId={summaryId}
    />
  );
}

interface DetailsProps {
  summaryId: string;
  approval: Approval;
  handle: string;
  destination?: string | undefined;
  now: number;
}

function Details({ approval, handle, destination, now, summaryId }: DetailsProps) {
  const { action } = approval;
  const { status } = useGate();
  return (
    <>
      <p id={summaryId} className="approval-row">
        {handle} wants to run <strong>{action.toolRef}</strong> on{' '}
        {destination ?? action.destination}
      </p>
      {approval.sub_agent && (
        <p className="approval-row approval-sub-agent">
          Requested by sub-agent {approval.sub_agent.name} of {handle}
        </p>
      )}
      {usesDesktop(action) && <p className="approval-row">{DESKTOP_PROGRAM_TEXT}</p>}
      {status.mode === 'enforce' && (
        <OriginLine origin={approval.origin} now={now} sayUnknown={false} />
      )}
      <Arguments args={action.arguments} />
      <RiskMeta approval={approval} now={now} />
    </>
  );
}

/** The "Risk: …. Expires …." line of an approval. */
export function RiskMeta({ approval, now }: { approval: Approval; now: number }) {
  return (
    <p className="approval-row approval-meta">
      Risk: {RISK_WORDS[approval.riskClass] ?? 'Unknown'}. Expires{' '}
      {formatRelative(approval.expiresAt, now)}.
    </p>
  );
}

/** The live region showing a card's status, with Dismiss when its rule failed to save. */
export function StatusRow({ ui, onDismiss }: { ui: CardUi; onDismiss?: () => void }) {
  return (
    <div aria-live="polite" className="approval-row approval-status">
      {statusText(ui)}
      {ui.outcome === 'approved' && ui.ruleError && (
        <span className="approval-note"> {RULE_ERROR_NOTE}</span>
      )}
      {ui.phase === 'resolved' && ui.ruleError && onDismiss && (
        <button type="button" className="button" onClick={onDismiss}>
          Dismiss
        </button>
      )}
    </div>
  );
}

function CardBody({
  approval,
  ui,
  handle,
  destination,
  onDecide,
  onVerify,
  onDismiss,
  now = Date.now(),
}: ApprovalCardProps) {
  const titleId = titleDomId(approval.id);
  const summaryId = summaryDomId(approval.id);
  const labels = { titleId, summaryId };
  return (
    <>
      <h3 id={titleId} className="approval-title">
        {titleText(ui)}
      </h3>
      <Details {...{ approval, handle, destination, now, summaryId }} />
      <StatusRow ui={ui} onDismiss={onDismiss} />
      <Actions {...{ approval, ui, handle, onDecide, onVerify }} {...labels} />
    </>
  );
}

/**
 * One pending approval: what the agent wants to do and the controls to decide.
 * @param props - approval, card state, agent handle and callbacks.
 * @returns the card as a list item.
 */
export function ApprovalCard(props: ApprovalCardProps) {
  const { approval, ui } = props;
  const pending = ui.phase !== 'resolved';
  return (
    <li className="turn turn-approval">
      <article
        id={approvalDomId(approval.id)}
        tabIndex={-1}
        aria-labelledby={titleDomId(approval.id)}
        className={`approval${pending ? ' approval-pending' : ''}`}
      >
        <CardBody {...props} />
      </article>
    </li>
  );
}
