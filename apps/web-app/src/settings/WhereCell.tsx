import { useId, useState, type ReactNode } from 'react';
import type { SecretStatus, SecretSummary } from '@magnet/api-contract/secrets';
import type { Agent } from '../api';
import { secretAgentName } from '../chat/secretRequests';
import type { SecretWhere, SecretWhereMap, WhereComputer } from '../secretWhere';
import { SkeletonRows } from '../states/Skeleton';
import { GiveOwnComputer } from './GiveOwnComputer';
import { WithheldFix, type CheckAll } from './WhereFix';
import { WhereChip, WhereIcon } from './WhereChip';
import {
  CANT_TELL,
  NO_AGENTS_VIEW,
  lineView,
  type LineView,
  noComputersView,
  offBannerText,
  offOnShared,
  orderedLines,
  statusText,
  type ChipIcon,
  type ChipTone,
  type StateView,
} from './secretWhereCopy';
import type { WherePhase } from './useSecretWhere';

const MAX_LINES = 3;
const MAX_NAMED = 2;

export interface WhereCellProps {
  row: SecretSummary;
  agents: Agent[];
  phase: WherePhase;
  where: SecretWhere | undefined;
  onGiveOwn?: (agentId: string) => void;
  onCheckAll?: CheckAll;
}

function Warning(props: { text: string; className?: string; as?: 'p' | 'div' }) {
  const { text, className, as: Tag = 'p' } = props;
  return (
    <Tag className={className === undefined ? 'where-warning' : `where-warning ${className}`}>
      <WhereIcon icon="warning" tone="warning" />
      <span>
        <span className="visually-hidden">Warning: </span>
        {text}
      </span>
    </Tag>
  );
}

function Details({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const id = `where-details-${useId()}`;
  return (
    <>
      <button
        type="button"
        className="button button-sm where-toggle"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        Details
      </button>
      <p id={id} className="settings-help where-details" hidden={!open}>
        {text}
      </p>
    </>
  );
}

function MoreAgents({
  rest,
  listId,
  onOpen,
}: {
  rest: number;
  listId: string;
  onOpen: () => void;
}) {
  return (
    <>
      {' and '}
      <button type="button" className="where-link" aria-controls={listId} onClick={onOpen}>
        {rest} more
      </button>
    </>
  );
}

function AgentNames({ ids, agents }: { ids: string[]; agents: Agent[] }) {
  const [all, setAll] = useState(false);
  const listId = `where-agents-${useId()}`;
  const shown = all ? ids : ids.slice(0, MAX_NAMED);
  if (ids.length === 0) return null;
  return (
    <p id={listId} className="settings-help where-agents">
      Agents: {shown.map((id) => secretAgentName(agents, id)).join(', ')}
      {ids.length > shown.length && (
        <MoreAgents rest={ids.length - shown.length} listId={listId} onOpen={() => setAll(true)} />
      )}
    </p>
  );
}

function ViewBody(props: { view: StateView; agents: Agent[]; ids?: string[]; fix?: ReactNode }) {
  const { view, agents, ids = [], fix } = props;
  return (
    <>
      <p className="settings-help where-short">
        {view.shortWarns && <span className="visually-hidden">Warning: </span>}
        {view.short}
      </p>
      {view.warning && <Warning text={view.warning} />}
      <AgentNames ids={ids} agents={agents} />
      {view.body && <p className="settings-help where-body">{view.body}</p>}
      {fix}
      {view.last && <p className="settings-help where-last">{view.last}</p>}
      {view.details && <Details text={view.details} />}
    </>
  );
}

function LineFix(props: WhereCellProps & { line: WhereComputer; view: LineView }) {
  const { row, agents, view, onGiveOwn, onCheckAll } = props;
  if (view.canCheckAll) {
    return <WithheldFix {...{ row, agents, onGiveOwn, onCheckAll }} agentIds={view.agentIds} />;
  }
  if (!view.canGiveOwn || !onGiveOwn) return null;
  return (
    <GiveOwnComputer
      secretName={row.name}
      agentIds={view.agentIds}
      agents={agents}
      onGive={onGiveOwn}
    />
  );
}

function Line(props: WhereCellProps & { line: WhereComputer }) {
  const { row, agents, line } = props;
  const view = lineView(row, line, agents);
  const fix = <LineFix {...props} view={view} />;
  return (
    <li className="where-line">
      <div className="where-line-head">
        <span className="where-title">{view.title}</span>
        <WhereChip text={view.chip} icon={view.icon} tone={view.tone} />
      </div>
      <ViewBody view={view} agents={agents} ids={view.agentIds} fix={view.canCheckAll && fix} />
      {!view.canCheckAll && fix}
    </li>
  );
}

function WholeLine({ view, agents }: { view: StateView; agents: Agent[] }) {
  return (
    <li className="where-line">
      <WhereChip text={view.chip} icon={view.icon} tone={view.tone} />
      <ViewBody view={view} agents={agents} />
    </li>
  );
}

function MoreLines({
  hidden,
  listId,
  onOpen,
}: {
  hidden: number;
  listId: string;
  onOpen: () => void;
}) {
  return (
    <button type="button" className="button button-sm" aria-controls={listId} onClick={onOpen}>
      Show {hidden} more computers
    </button>
  );
}

function ComputerLines(props: WhereCellProps & { where: SecretWhere }) {
  const [all, setAll] = useState(false);
  const listId = `where-more-${useId()}`;
  const lines = orderedLines(props.where, props.agents);
  const shown = all ? lines : lines.slice(0, MAX_LINES);
  return (
    <>
      <ul id={listId} className="where-lines">
        {shown.map((line, index) => (
          <Line key={`${line.id}-${String(index)}`} {...props} line={line} />
        ))}
      </ul>
      {lines.length > shown.length && (
        <MoreLines
          hidden={lines.length - shown.length}
          listId={listId}
          onOpen={() => setAll(true)}
        />
      )}
    </>
  );
}

function Single({ view, agents }: { view: StateView; agents: Agent[] }) {
  return (
    <ul className="where-lines">
      <WholeLine view={view} agents={agents} />
    </ul>
  );
}

export function WhereCellContent(props: WhereCellProps) {
  const { row, agents, phase, where } = props;
  const plain = statusText(row);
  if (plain !== null) return <p className="settings-help">{plain}</p>;
  if (phase === 'loading')
    return <SkeletonRows count={1} label="Checking where this works…" className="where-skeleton" />;
  if (phase !== 'ready' || where === undefined) return <Single view={CANT_TELL} agents={agents} />;
  if (where.secretState === 'no_agents_ticked')
    return <Single view={NO_AGENTS_VIEW} agents={agents} />;
  if (where.secretState !== 'ok') return <Single view={CANT_TELL} agents={agents} />;
  if (where.computers.length === 0)
    return <Single view={noComputersView(row, agents)} agents={agents} />;
  return <ComputerLines {...props} where={where} />;
}

const OFF_ON_SHARED = 'Off on shared computer';

const STATUS_CHIPS: Record<SecretStatus, { icon: ChipIcon; tone: ChipTone }> = {
  set: { icon: 'check', tone: 'positive' },
  pending: { icon: 'clock', tone: 'accent' },
  revoked: { icon: 'slash', tone: 'muted' },
};

export function StatusChip({ status, label }: { status: SecretStatus; label: string }) {
  const { icon, tone } = STATUS_CHIPS[status];
  return <WhereChip text={label} icon={icon} tone={tone} />;
}

export function OffOnSharedLine(props: { row: SecretSummary; where: SecretWhere | undefined }) {
  if (!offOnShared(props.row, props.where)) return null;
  return <Warning text={OFF_ON_SHARED} className="settings-help" as="div" />;
}

export function OffOnSharedBanner(props: { rows: SecretSummary[]; map: SecretWhereMap }) {
  const names = props.rows.filter((row) => offOnShared(row, props.map[row.id])).map((r) => r.name);
  if (names.length === 0) return null;
  return <Warning text={offBannerText(names)} />;
}
