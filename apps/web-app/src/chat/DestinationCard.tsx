import type { Approval, DecisionScope } from '../api';
import {
  Arguments,
  RiskMeta,
  StatusRow,
  VerifyButton,
  approvalDomId,
  summaryDomId,
  titleText,
} from './ApprovalCard';
import type { CardUi } from './approvals';
import { OriginLine } from './OriginLine';
import { LIFT_DISCLOSURE } from '../gate/disclosure';
import { useGate } from '../gate/GateContext';
import { egressTarget, isEgressApproval, offersRunScope } from './runScope';

const RISK_LINE = 'Sends data outside Magnet.';
const MIXED_TITLE = 'Decided';
const MIXED_APPROVE = 'Approve (tools once, sites for this run)';

/** One request on a destination-gate card. */
export interface DestinationRow {
  approval: Approval;
  ui: CardUi;
  /** Agent handle including the leading @. */
  handle: string;
  /** What to show for the destination instead of `action.destination`, e.g. `@bob` for `agent:<id>`. */
  destination?: string;
}

/** Props of DestinationCard. */
export interface DestinationCardProps {
  /** Requests of one run, shown together; never empty. */
  rows: DestinationRow[];
  /** Decides the given approvals, each with its own action hash. */
  onDecide: (approvals: Approval[], approve: boolean, scope: DecisionScope) => void;
  onVerify: (approval: Approval) => void;
  /** Current time in ms; injectable for tests. */
  now?: number;
}

const isOpen = (row: DestinationRow) => row.ui.phase !== 'resolved';
const isDecidable = (row: DestinationRow) =>
  isOpen(row) && row.ui.phase !== 'submitting' && row.ui.phase !== 'step_up_required';

function cardTitle(rows: DestinationRow[]): string {
  if (rows.some(isOpen)) return titleText({ phase: 'idle' });
  const titles = new Set(rows.map((row) => titleText(row.ui)));
  return titles.size === 1 ? [...titles][0] : MIXED_TITLE;
}

/** The one-line summary: an egress card with a port names the host and port; others name the tool. */
function RowSummary({
  approval,
  handle,
  destination,
}: {
  approval: Approval;
  handle: string;
  destination?: string | undefined;
}) {
  const { action } = approval;
  const egress = egressTarget(action.destination);
  if (egress && egress.port !== null) {
    return (
      <>
        Allow {handle} to connect to {egress.host} on port {egress.port}?
      </>
    );
  }
  return (
    <>
      {handle} wants to run <strong>{action.toolRef}</strong> on {destination ?? action.destination}
    </>
  );
}

function RowItem({ row, now }: { row: DestinationRow; now: number }) {
  const { approval, ui, handle, destination } = row;
  const { action } = approval;
  return (
    <li
      id={approvalDomId(approval.id)}
      tabIndex={-1}
      data-approval-row
      className="approval-request"
    >
      <p id={summaryDomId(approval.id)} className="approval-row">
        <RowSummary approval={approval} handle={handle} destination={destination} />
      </p>
      <OriginLine origin={approval.origin} now={now} sayUnknown />
      <Arguments args={action.arguments} />
      <RiskMeta approval={approval} now={now} />
      <StatusRow ui={ui} />
    </li>
  );
}

interface DecisionsProps {
  rows: DestinationRow[];
  titleId: string;
  onDecide: DestinationCardProps['onDecide'];
}

function splitRows(rows: DestinationRow[]) {
  const decidable = rows.filter(isDecidable).map((row) => row.approval);
  const open = rows.filter(isOpen);
  return {
    decidable,
    proxy: decidable.filter(isEgressApproval),
    tools: decidable.filter((approval) => !isEgressApproval(approval)),
    busy: open.some((row) => row.ui.phase === 'submitting'),
    describedBy: open.map((row) => summaryDomId(row.approval.id)).join(' '),
    canRun: open.every((row) => offersRunScope(row.approval) && !row.ui.onlyOnce),
  };
}

type RowSplit = ReturnType<typeof splitRows>;

interface ChoiceProps {
  split: RowSplit;
  className: string;
  onClick: () => void;
  children: string;
}

function Choice({ split, className, onClick, children }: ChoiceProps) {
  const { busy, describedBy } = split;
  return (
    <button
      type="button"
      disabled={busy}
      aria-describedby={describedBy}
      className={className}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

interface ApproveProps {
  split: RowSplit;
  onDecide: DecisionsProps['onDecide'];
}

/** The approve that is not a plain run grant: once for tools, and for a mixed card tools-once. */
function OnceChoice({ split, onDecide }: ApproveProps) {
  const { decidable, proxy, tools } = split;
  if (proxy.length === 0) {
    return (
      <Choice
        split={split}
        className="button button-primary"
        onClick={() => onDecide(decidable, true, 'once')}
      >
        Approve once
      </Choice>
    );
  }
  if (tools.length === 0) return null;
  const approveMixed = () => {
    onDecide(tools, true, 'once');
    onDecide(proxy, true, 'run');
  };
  return (
    <Choice split={split} className="button button-primary" onClick={approveMixed}>
      {MIXED_APPROVE}
    </Choice>
  );
}

function ApproveButtons({ split, onDecide }: ApproveProps) {
  return (
    <>
      {split.canRun && (
        <Choice
          split={split}
          className="button"
          onClick={() => onDecide(split.decidable, true, 'run')}
        >
          Approve for this run
        </Choice>
      )}
      <OnceChoice split={split} onDecide={onDecide} />
    </>
  );
}

function Decisions({ rows, titleId, onDecide }: DecisionsProps) {
  const { status } = useGate();
  const split = splitRows(rows);
  return (
    <>
      {split.canRun && status.mode === 'enforce' && (
        <p className="approval-row approval-risk">{LIFT_DISCLOSURE}</p>
      )}
      <div className="approval-actions" role="group" aria-labelledby={titleId}>
        {/* A proxy request has no action to bind "once" to, so its approve is always a run grant. */}
        <ApproveButtons split={split} onDecide={onDecide} />
        <Choice
          split={split}
          className="button button-deny"
          onClick={() => onDecide(split.decidable, false, 'once')}
        >
          Deny
        </Choice>
      </div>
    </>
  );
}

interface CardExtras {
  onVerify: (approval: Approval) => void;
  now: number;
}

function Actions(props: DecisionsProps & Pick<CardExtras, 'onVerify'>) {
  const { rows, titleId, onDecide, onVerify } = props;
  if (!rows.some(isOpen)) return null;
  const stepUp = rows.find((row) => row.ui.phase === 'step_up_required');
  if (!stepUp) return <Decisions {...props} />;
  const split = splitRows(rows);
  return (
    <div className="approval-actions" role="group" aria-labelledby={titleId}>
      <VerifyButton
        summaryId={summaryDomId(stepUp.approval.id)}
        onVerify={() => onVerify(stepUp.approval)}
      />
      <Choice
        split={split}
        className="button button-deny"
        onClick={() => onDecide(split.decidable, false, 'once')}
      >
        Deny
      </Choice>
    </div>
  );
}

function CardBody({ rows, titleId, onDecide, onVerify, now }: DecisionsProps & CardExtras) {
  return (
    <>
      <h3 id={titleId} className="approval-title">
        {cardTitle(rows)}
      </h3>
      <ul className="approval-requests" aria-label="Requests in this card">
        {rows.map((row) => (
          <RowItem key={row.approval.id} row={row} now={now} />
        ))}
      </ul>
      <p className="approval-row approval-risk">{RISK_LINE}</p>
      <Actions rows={rows} titleId={titleId} onDecide={onDecide} onVerify={onVerify} />
    </>
  );
}

/**
 * One or more pending requests of a run that the destination gate raised, with the controls to
 * decide them together. Origin and arguments are shown as plain text.
 * @param props - rows, decision callbacks and an optional clock.
 * @returns the card as a list item.
 */
export function DestinationCard({
  rows,
  onDecide,
  onVerify,
  now = Date.now(),
}: DestinationCardProps) {
  const first = rows[0].approval;
  const domId = approvalDomId(`group-${first.runId ?? first.id}`);
  const pending = rows.some(isOpen);
  return (
    <li className="turn turn-approval">
      <article
        id={domId}
        tabIndex={-1}
        aria-labelledby={`${domId}-title`}
        className={`approval${pending ? ' approval-pending' : ''}`}
      >
        <CardBody {...{ rows, onDecide, onVerify, now }} titleId={`${domId}-title`} />
      </article>
    </li>
  );
}
