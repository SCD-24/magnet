import { useRef, useState, type ComponentProps, type ReactNode } from 'react';
import type { Agent } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { markStateText, type AgentMarkState } from './AgentMark';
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
import { useActivityAnnouncements, withAnnouncements } from './railAnnounce';
import { RailSectionList, type RailSectionView } from './RailSectionGroup';
import {
  useSectionMenu,
  type SectionMenuBinding,
  type SectionMenuHandlers,
} from './RailSectionMenu';
import { RoomRailGroup, type RoomRailGroupProps } from './RoomRailGroup';
import { useRowContextMenu, type RowMenuProps } from './useRowContextMenu';
import { isMac, shortcutLabel } from './useQuickSwitcher';
import { RailBottom } from './RailBottom';
import { RailBrand } from './Wordmark';
import { WorkingDot, type WorkingStatus } from './WorkingStatus';

export const RAIL_LABEL = 'TEAMMATES';
export const ARCHIVED_LABEL = 'ARCHIVED';

export interface AgentRailProps extends RailMenuHandlers, SectionMenuHandlers {
  agents: Agent[];
  archivedAgents?: Agent[];
  hiddenAgents?: Agent[];
  hiddenIds?: ReadonlySet<string>;
  defaultAgentId?: string;
  selectedId: string;
  onSelect: (id: string) => void;
  unreadIds?: ReadonlySet<string>;
  working?: Readonly<Record<string, WorkingStatus>>;
  activity?: Readonly<Record<string, AgentMarkState>>;
  footer?: ReactNode;
  onNewAgent?: () => void;
  onSharedFiles?: () => void;
  rooms?: RoomRailGroupProps;
  sections?: RailSectionView[];
  onToggleSection?: (id: string, open: boolean) => void;
  onJumpTo?: () => void;
  jumpOpen?: boolean;
}

interface ListProps extends AgentRailProps {
  sectionMenu?: SectionMenuBinding;
  rowProps?: (agentId: string) => RowMenuProps;
  tooltip: RailTooltipControl;
  rows?: Agent[];
  listClass?: string;
  listLabel?: string;
}

interface ItemProps {
  agent: Agent;
  selected: boolean;
  unread: boolean;
  working?: WorkingStatus;
  state?: AgentMarkState;
  onSelect: (id: string) => void;
  menuProps?: RowMenuProps;
  tipProps: RailTipHandlers;
}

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

function describedBy(agent: Agent, working?: WorkingStatus): string | undefined {
  return working || agent.status === 'archived' ? undefined : `rail-model-${agent.id}`;
}

function RailItemText({ agent, working, state }: Pick<ItemProps, 'agent' | 'working' | 'state'>) {
  const text = markStateText(state);
  return (
    <span className="rail-item-text">
      <span className="rail-item-name">{formatHandle(agent.handle)}</span>
      {text && <span className="visually-hidden">{', ' + text}</span>}
      <RailSecondLine agent={agent} working={working} />
    </span>
  );
}

function RailItem(props: ItemProps) {
  const { agent, selected, unread, working, state, onSelect, menuProps, tipProps } = props;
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
      <AgentAvatar agent={agent} state={state} />
      <RailItemText agent={agent} working={working} state={state} />
    </button>
  );
}

function RailList(props: ListProps) {
  const { selectedId, onSelect, unreadIds, working, activity, rowProps, tooltip } = props;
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
            state={activity?.[agent.id]}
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
    </>
  );
}

function hasMenu({ onOpenDetails, onMarkRead, onHide, onUnhide }: RailMenuHandlers): boolean {
  return Boolean(onOpenDetails ?? onMarkRead ?? onHide ?? onUnhide);
}

function unreadOf(props: AgentRailProps, agentId: string): boolean {
  return props.unreadIds?.has(agentId) ?? false;
}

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
      state={props.activity?.[agent.id]}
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

function RailLiveRegion({ message }: { message: string }) {
  return (
    <div className="visually-hidden" role="status" aria-live="polite">
      {message}
    </div>
  );
}

function RailLists(props: ListProps & { restoreFocus: RestoreFocus }) {
  return (
    <>
      <RailSectionList
        {...props}
        teammatesLabel={RAIL_LABEL}
        sectionMenuProps={props.sectionMenu?.sectionProps}
        sectionTipProps={props.tooltip.labelHandlers}
        teammatesMenuProps={props.sectionMenu?.teammatesProps}
        renderList={(rows, label) => <RailList {...props} rows={rows} listLabel={label} />}
      />
      {props.rooms && <RoomRailGroup {...props.rooms} />}
      <RailHidden {...props} />
      <ArchivedGroup {...props} />
    </>
  );
}

export function AgentRail(rail: AgentRailProps) {
  const [message, setMessage] = useState('');
  const wired = withAnnouncements(rail, setMessage);
  useActivityAnnouncements(rail, setMessage);
  const { nav, target, rowProps, close, restoreFocus, enabled } = useRailMenuState(wired);
  const sectionMenu = useSectionMenu(wired, nav, wired.sections);
  const tooltip = useRailTooltip();
  return (
    <nav ref={nav} className="rail" aria-label="Agents">
      <RailHeading {...wired} tooltip={tooltip} />
      <RailLists
        {...wired}
        rowProps={enabled ? rowProps : undefined}
        sectionMenu={sectionMenu}
        tooltip={tooltip}
        restoreFocus={restoreFocus}
      />
      <RailTooltip tip={tooltip.tip} />
      {sectionMenu?.node}
      {enabled && target && <RailMenu {...{ rail: wired, target, nav, close, restoreFocus }} />}
      <RailBottom onSharedFiles={wired.onSharedFiles} footer={wired.footer} tooltip={tooltip} />
      <RailLiveRegion message={message} />
    </nav>
  );
}
