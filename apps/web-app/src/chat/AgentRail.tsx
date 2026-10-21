import { useRef, useState, type ComponentProps, type ReactNode } from 'react';
import type { Agent } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { formatHandle } from './handle';
import { ModelBadge } from './ModelBadge';
import { HiddenGroup } from './RailHiddenGroup';
import {
  RailMenuHost,
  useRailFocus,
  type RailMenuHandlers,
  type RestoreFocus,
} from './RailMenuHost';
import {
  RailTooltip,
  useRailTooltip,
  type RailTipHandlers,
  type RailTooltipControl,
} from './RailTooltip';
import { RoomRailGroup, type RoomRailGroupProps } from './RoomRailGroup';
import { useRowContextMenu, type RowMenuProps } from './useRowContextMenu';
import { isMac, shortcutLabel } from './useQuickSwitcher';
import { RailBrand } from './Wordmark';
import { WorkingDot, type WorkingStatus } from './WorkingStatus';

/** Section label above the agent rows. */
export const RAIL_LABEL = 'TEAMMATES';
/** Section label above the archived agent rows. */
export const ARCHIVED_LABEL = 'ARCHIVED';

/** Props of AgentRail. */
export interface AgentRailProps extends RailMenuHandlers {
  agents: Agent[];
  /** Archived agents, listed under an ARCHIVED label below the rooms; none, no group. */
  archivedAgents?: Agent[];
  /** Agents hidden from the sidebar, listed in a collapsed 'Hidden (N)' group; none, no group. */
  hiddenAgents?: Agent[];
  /** Ids of every hidden agent, a selected hidden one shows in the Hidden group. */
  hiddenIds?: ReadonlySet<string>;
  /** The user's first agent: it cannot be archived or deleted. */
  defaultAgentId?: string;
  selectedId: string;
  onSelect: (id: string) => void;
  /** Ids of agents with unread replies; their rows show a dot. */
  unreadIds?: ReadonlySet<string>;
  /** Agents working for another agent, by id; their rows show a dot and the status text. */
  working?: Readonly<Record<string, WorkingStatus>>;
  /** Pinned to the bottom of the rail. */
  footer?: ReactNode;
  /** Shows the '+ New agent' button at the top of the rail. */
  onNewAgent?: () => void;
  /** Shows a 'Shared files' item above the footer. */
  onSharedFiles?: () => void;
  /** Shows the rooms group under the agent rows. */
  rooms?: RoomRailGroupProps;
  /** Shows the 'Jump to…' field that opens the quick switcher. */
  onJumpTo?: () => void;
  /** Whether the quick switcher is open (aria-expanded of the field). */
  jumpOpen?: boolean;
}

interface ListProps extends AgentRailProps {
  /** Present when the rows have a context menu. */
  rowProps?: (agentId: string) => RowMenuProps;
  tooltip: RailTooltipControl;
  /** Rows to draw; defaults to the active agents. */
  rows?: Agent[];
  /** Class and accessible name of the list; defaults to the active agents' list. */
  listClass?: string;
  listLabel?: string;
}

interface ItemProps {
  agent: Agent;
  selected: boolean;
  unread: boolean;
  working?: WorkingStatus;
  onSelect: (id: string) => void;
  menuProps?: RowMenuProps;
  tipProps: RailTipHandlers;
}

/** Second line of a row: the model badge, or the working-for status while the agent works. */
function RailSecondLine({ agent, working }: { agent: Agent; working?: WorkingStatus }) {
  if (agent.status === 'archived') return <span className="rail-item-archived">Archived</span>;
  if (working) {
    return (
      <span className="rail-item-working">
        <WorkingDot />
        <span className="rail-item-working-text">{working.label}</span>
      </span>
    );
  }
  return (
    <span className="rail-item-model" aria-hidden="true">
      <ModelBadge agent={agent} compact labelId={`rail-model-${agent.id}`} />
    </span>
  );
}

/** The model badge describes an active, idle row; archived and working rows have none. */
function describedBy(agent: Agent, working?: WorkingStatus): string | undefined {
  return working || agent.status === 'archived' ? undefined : `rail-model-${agent.id}`;
}

function RailItem({ agent, selected, unread, working, onSelect, menuProps, tipProps }: ItemProps) {
  return (
    <button
      type="button"
      className="rail-item"
      data-agent-id={agent.id}
      data-unread={unread ? '' : undefined}
      data-working={working ? '' : undefined}
      data-archived={agent.status === 'archived' ? '' : undefined}
      aria-haspopup={menuProps ? 'menu' : undefined}
      aria-current={selected ? 'true' : undefined}
      aria-describedby={describedBy(agent, working)}
      onClick={() => onSelect(agent.id)}
      {...tipProps}
      {...menuProps}
    >
      <AgentAvatar agent={agent} />
      <span className="rail-item-text">
        <span className="rail-item-name">{formatHandle(agent.handle)}</span>
        <RailSecondLine agent={agent} working={working} />
      </span>
    </button>
  );
}

function RailList(props: ListProps) {
  const { selectedId, onSelect, unreadIds, working, rowProps, tooltip } = props;
  const rows = props.rows ?? props.agents;
  return (
    <ul className={props.listClass ?? 'rail-list'} aria-label={props.listLabel}>
      {rows.map((agent) => (
        <li key={agent.id}>
          <RailItem
            agent={agent}
            selected={agent.id === selectedId}
            unread={unreadIds?.has(agent.id) ?? false}
            working={working?.[agent.id]}
            onSelect={onSelect}
            menuProps={rowProps?.(agent.id)}
            tipProps={tooltip.handlers(agent)}
          />
        </li>
      ))}
    </ul>
  );
}

function SearchIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M10.5 10.5L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

interface JumpFieldProps {
  onJump: () => void;
  open?: boolean;
  tooltip: RailTooltipControl;
}

/** The 'Jump to…' field; on the icon rail it is a search icon with a tooltip. */
function JumpField({ onJump, open, tooltip }: JumpFieldProps) {
  const hint = shortcutLabel();
  return (
    <button
      type="button"
      className="rail-jump"
      aria-label="Jump to…"
      aria-haspopup="dialog"
      aria-expanded={open ?? false}
      aria-keyshortcuts={isMac() ? 'Meta+K' : 'Control+K'}
      onClick={onJump}
      {...tooltip.labelHandlers('jump-to', `Jump to… (${hint})`)}
    >
      <SearchIcon />
      <span className="rail-jump-text" aria-hidden="true">
        Jump to…
      </span>
      {/* The hint is drawn by CSS so the visible text stays equal to the accessible name. */}
      <kbd className="rail-jump-kbd" aria-hidden="true" data-hint={hint} />
    </button>
  );
}

interface HeadingProps {
  onNewAgent?: () => void;
  onJumpTo?: () => void;
  jumpOpen?: boolean;
  tooltip: RailTooltipControl;
}

/** The wordmark, the New agent button, the Jump to field and the TEAMMATES label above the rows. */
function RailHeading({ onNewAgent, onJumpTo, jumpOpen, tooltip }: HeadingProps) {
  return (
    <>
      <RailBrand />
      {onNewAgent && (
        <button type="button" className="rail-new-agent" onClick={onNewAgent}>
          <span className="rail-new-agent-plus" aria-hidden="true">
            +
          </span>
          <span className="rail-new-agent-text">New agent</span>
        </button>
      )}
      {onJumpTo && <JumpField onJump={onJumpTo} open={jumpOpen} tooltip={tooltip} />}
      <p className="rail-label">{RAIL_LABEL}</p>
    </>
  );
}

/** The 'Shared files' item at the bottom of the rail; its text is the name on the icon rail too. */
function SharedFilesItem({ onOpen }: { onOpen: () => void }) {
  return (
    <button
      type="button"
      className="rail-shared-files"
      data-shared-files-trigger=""
      onClick={onOpen}
    >
      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
        <path
          d="M1.5 4.5a1 1 0 0 1 1-1h3.4l1.4 1.5h5.2a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
      </svg>
      <span className="rail-shared-files-text">Shared files</span>
    </button>
  );
}

interface BottomProps {
  onSharedFiles?: () => void;
  footer?: ReactNode;
}

function RailBottom({ onSharedFiles, footer }: BottomProps) {
  return (
    <>
      {onSharedFiles && <SharedFilesItem onOpen={onSharedFiles} />}
      {footer && <div className="rail-footer">{footer}</div>}
    </>
  );
}

function hasMenu({ onOpenDetails, onMarkRead, onHide, onUnhide }: RailMenuHandlers): boolean {
  return Boolean(onOpenDetails ?? onMarkRead ?? onHide ?? onUnhide);
}

function unreadOf(props: AgentRailProps, agentId: string): boolean {
  return props.unreadIds?.has(agentId) ?? false;
}

/** The archived rows, under their own label; nothing when no agent is archived. */
function ArchivedGroup(props: ListProps) {
  const archived = props.archivedAgents;
  if (!archived || archived.length === 0) return null;
  return (
    <div className="rail-archived">
      <p className="rail-label">{ARCHIVED_LABEL}</p>
      <RailList
        {...props}
        rows={archived}
        listClass="rail-archived-list"
        listLabel="Archived agents"
      />
    </div>
  );
}

function RailHidden(props: ListProps & { restoreFocus: RestoreFocus }) {
  const { hiddenAgents, onUnhide, onArchive, restoreFocus, tooltip } = props;
  const renderRow = (agent: Agent): ReactNode => (
    <RailItem
      agent={agent}
      selected={agent.id === props.selectedId}
      unread={unreadOf(props, agent.id)}
      working={props.working?.[agent.id]}
      onSelect={props.onSelect}
      menuProps={props.rowProps?.(agent.id)}
      tipProps={tooltip.handlers(agent)}
    />
  );
  const { selectedId } = props;
  return (
    <HiddenGroup {...{ hiddenAgents, onUnhide, onArchive, restoreFocus, renderRow, selectedId }} />
  );
}

function useRailMenuState(props: AgentRailProps) {
  const nav = useRef<HTMLElement>(null);
  const { target, rowProps, close } = useRowContextMenu();
  const restoreFocus = useRailFocus(nav);
  return { nav, target, rowProps, close, restoreFocus, enabled: hasMenu(props) };
}

/** Whether an agent is hidden, read from hiddenIds rather than the hiddenAgents list. */
function isHidden(rail: AgentRailProps, id: string): boolean {
  return rail.hiddenIds?.has(id) ?? rail.hiddenAgents?.some((a) => a.id === id) ?? false;
}

function RailMenu(args: {
  rail: AgentRailProps;
  target: ComponentProps<typeof RailMenuHost>['target'];
  nav: ComponentProps<typeof RailMenuHost>['nav'];
  close: () => void;
  restoreFocus: RestoreFocus;
}) {
  const { rail, target, nav, close, restoreFocus } = args;
  return (
    <RailMenuHost
      target={target}
      unread={unreadOf(rail, target.agentId)}
      archived={rail.archivedAgents?.some((a) => a.id === target.agentId) ?? false}
      hidden={isHidden(rail, target.agentId)}
      isDefault={target.agentId === rail.defaultAgentId}
      handlers={rail}
      nav={nav}
      close={close}
      restoreFocus={restoreFocus}
    />
  );
}

/** Wraps Show in sidebar and Archive so the rail's live region announces their result. */
function withAnnouncements(rail: AgentRailProps, say: (text: string) => void): AgentRailProps {
  const handleOf = (id: string): string => {
    const all = [...rail.agents, ...(rail.hiddenAgents ?? []), ...(rail.archivedAgents ?? [])];
    const agent = all.find((a) => a.id === id);
    return agent ? formatHandle(agent.handle) : 'Agent';
  };
  const { onUnhide, onArchive } = rail;
  return {
    ...rail,
    onUnhide:
      onUnhide &&
      ((id: string): void => {
        onUnhide(id);
        say(`${handleOf(id)} is back in the sidebar.`);
      }),
    onArchive:
      onArchive &&
      ((id: string): void => {
        onArchive(id);
        say(`${handleOf(id)} archived.`);
      }),
  };
}

/** The one polite live region of the rail; it announces Show in sidebar and Archive results. */
function RailLiveRegion({ message }: { message: string }) {
  return (
    <div className="visually-hidden" role="status" aria-live="polite">
      {message}
    </div>
  );
}

/**
 * Agent list: a nav rail on wide screens, an icon rail on tablets and the content of the agent
 * drawer on phones (see ChatView). When row actions are given, each row has a context menu
 * (right-click, Shift+F10, ContextMenu key, long-press).
 * @param props - agents, selection, change callback and the optional row actions.
 * @returns the rail.
 */
export function AgentRail(rail: AgentRailProps) {
  const [message, setMessage] = useState('');
  const wired = withAnnouncements(rail, setMessage);
  const { nav, target, rowProps, close, restoreFocus, enabled } = useRailMenuState(wired);
  const tooltip = useRailTooltip();
  return (
    <nav ref={nav} className="rail" aria-label="Agents">
      <RailHeading {...wired} tooltip={tooltip} />
      <RailList {...wired} rowProps={enabled ? rowProps : undefined} tooltip={tooltip} />
      {wired.rooms && <RoomRailGroup {...wired.rooms} />}
      <RailHidden
        {...wired}
        rowProps={enabled ? rowProps : undefined}
        tooltip={tooltip}
        restoreFocus={restoreFocus}
      />
      <ArchivedGroup {...wired} rowProps={enabled ? rowProps : undefined} tooltip={tooltip} />
      <RailTooltip tip={tooltip.tip} />
      {enabled && target && <RailMenu {...{ rail: wired, target, nav, close, restoreFocus }} />}
      <RailBottom onSharedFiles={wired.onSharedFiles} footer={wired.footer} />
      <RailLiveRegion message={message} />
    </nav>
  );
}
