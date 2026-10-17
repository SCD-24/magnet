import { useRef, type ReactNode } from 'react';
import type { Agent } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { formatHandle } from './handle';
import { ModelBadge } from './ModelBadge';
import { RailMenuHost, useRailFocus, type RailMenuHandlers } from './RailMenuHost';
import {
  RailTooltip,
  useRailTooltip,
  type RailTipHandlers,
  type RailTooltipControl,
} from './RailTooltip';
import { RoomRailGroup, type RoomRailGroupProps } from './RoomRailGroup';
import { useRowContextMenu, type RowMenuProps } from './useRowContextMenu';
import { RailBrand } from './Wordmark';
import { WorkingDot, type WorkingStatus } from './WorkingStatus';

/** Section label above the agent rows. */
export const RAIL_LABEL = 'TEAMMATES';

/** Props of AgentRail. */
export interface AgentRailProps extends RailMenuHandlers {
  agents: Agent[];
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
  /** Shows the Rooms group under the agent rows. */
  rooms?: RoomRailGroupProps;
}

interface ListProps extends AgentRailProps {
  /** Present when the rows have a context menu. */
  rowProps?: (agentId: string) => RowMenuProps;
  tooltip: RailTooltipControl;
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

function RailItem({ agent, selected, unread, working, onSelect, menuProps, tipProps }: ItemProps) {
  return (
    <button
      type="button"
      className="rail-item"
      data-agent-id={agent.id}
      data-unread={unread ? '' : undefined}
      data-working={working ? '' : undefined}
      aria-haspopup={menuProps ? 'menu' : undefined}
      aria-current={selected ? 'true' : undefined}
      aria-describedby={working ? undefined : `rail-model-${agent.id}`}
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
  const { agents, selectedId, onSelect, unreadIds, working, rowProps, tooltip } = props;
  return (
    <ul className="rail-list">
      {agents.map((agent) => (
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

/** The wordmark, the optional New agent button and the TEAMMATES section label above the rows. */
function RailHeading({ onNewAgent }: { onNewAgent?: () => void }) {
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

function hasMenu({ onOpenDetails, onMarkRead, onHide }: RailMenuHandlers): boolean {
  return Boolean(onOpenDetails ?? onMarkRead ?? onHide);
}

function useRailMenuState(props: AgentRailProps) {
  const nav = useRef<HTMLElement>(null);
  const { target, rowProps, close } = useRowContextMenu();
  const restoreFocus = useRailFocus(nav);
  return { nav, target, rowProps, close, restoreFocus, enabled: hasMenu(props) };
}

/**
 * Agent list: a nav rail on wide screens, an icon rail on tablets and the content of the agent
 * drawer on phones (see ChatView). When row actions are given, each row has a context menu
 * (right-click, Shift+F10, ContextMenu key, long-press).
 * @param props - agents, selection, change callback and the optional row actions.
 * @returns the rail.
 */
export function AgentRail(props: AgentRailProps) {
  const { nav, target, rowProps, close, restoreFocus, enabled } = useRailMenuState(props);
  const tooltip = useRailTooltip();
  return (
    <nav ref={nav} className="rail" aria-label="Agents">
      <RailHeading onNewAgent={props.onNewAgent} />
      <RailList {...props} rowProps={enabled ? rowProps : undefined} tooltip={tooltip} />
      {props.rooms && <RoomRailGroup {...props.rooms} />}
      <RailTooltip tip={tooltip.tip} />
      {enabled && target && (
        <RailMenuHost
          target={target}
          unread={props.unreadIds?.has(target.agentId) ?? false}
          handlers={props}
          nav={nav}
          close={close}
          restoreFocus={restoreFocus}
        />
      )}
      <RailBottom onSharedFiles={props.onSharedFiles} footer={props.footer} />
    </nav>
  );
}
