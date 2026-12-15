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

/** At most this many computers show before "Show n more computers". */
const MAX_LINES = 3;
/** Agents named before "and n more". */
const MAX_NAMED = 2;

/** What a cell needs to draw one secret's state. */
export interface WhereCellProps {
  row: SecretSummary;
  agents: Agent[];
  phase: WherePhase;
  where: SecretWhere | undefined;
  /** Opens an agent's Computer tab; absent when the app cannot. */
  onGiveOwn?: (agentId: string) => void;
  /** Ticks every current agent for the secret; absent when the page cannot. */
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

function ViewBody(props: {
  view: StateView;
  agents: Agent[];
  ids?: string[];
  /** The ways to fix the state; they sit between the explanation and the closing line. */
  fix?: ReactNode;
}) {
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

/** The buttons under a line: the two fixes when the secret is off here, else give-own alone. */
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

/** One computer: its name, the state chip, the sentence, the warning, the details and the buttons. */
function Line(props: WhereCellProps & { line: WhereComputer }) {
  const { row, agents, line } = props;
  const view = lineView(row, line, agents);
  const fix = <LineFix {...props} view={view} />;
  return (
    <li className="where-line">
      <span className="where-title">{view.title}</span>{' '}
      <WhereChip text={view.chip} icon={view.icon} tone={view.tone} />
      <ViewBody view={view} agents={agents} ids={view.agentIds} fix={view.canCheckAll && fix} />
      {!view.canCheckAll && fix}
    </li>
  );
}

/** A line made of one view and no computer: Can't tell, no agents checked, no computers. */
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

/**
 * The "Where it works" cell of a secret. It shows only what the server reported; while the answer
 * is loading it shows a skeleton, and when there is none it says "Can't tell".
 * @param props - the secret, the agents, the read's phase, its answer for this secret and the opener.
 * @returns the cell's content.
 */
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

/** What the card adds under its header for a set secret that is off on the shared computer. */
const OFF_ON_SHARED = 'Off on shared computer';

/** The chip of each secret status: icon plus words, so the state never rests on colour. */
const STATUS_CHIPS: Record<SecretStatus, { icon: ChipIcon; tone: ChipTone }> = {
  set: { icon: 'check', tone: 'positive' },
  pending: { icon: 'clock', tone: 'accent' },
  revoked: { icon: 'slash', tone: 'muted' },
};

/**
 * The status chip of a secret's card.
 * @param props - the status and its words.
 * @returns the chip.
 */
export function StatusChip({ status, label }: { status: SecretStatus; label: string }) {
  const { icon, tone } = STATUS_CHIPS[status];
  return <WhereChip text={label} icon={icon} tone={tone} />;
}

/**
 * The line under the card header for a set secret that is withheld on the shared computer, with a
 * warning icon, so the eye that lands on "Set" also sees it is off. Static text.
 * @param props - the secret, and the server's answer for it (none while loading or failed).
 * @returns the line, or nothing.
 */
export function OffOnSharedLine(props: { row: SecretSummary; where: SecretWhere | undefined }) {
  if (!offOnShared(props.row, props.where)) return null;
  return <Warning text={OFF_ON_SHARED} className="settings-help" as="div" />;
}

/**
 * The banner above the table: one static sentence naming the secrets that are off on the shared
 * computer. It is not a live region, so it does not speak on every reload.
 * @param props - the rows and the server's answers.
 * @returns the banner, or nothing when no set secret is withheld.
 */
export function OffOnSharedBanner(props: { rows: SecretSummary[]; map: SecretWhereMap }) {
  const names = props.rows.filter((row) => offOnShared(row, props.map[row.id])).map((r) => r.name);
  if (names.length === 0) return null;
  return <Warning text={offBannerText(names)} />;
}
