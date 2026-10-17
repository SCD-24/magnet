import { useRef, type ReactNode } from 'react';
import type { Agent } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { formatHandle } from './handle';
import { ModelBadge } from './ModelBadge';
import { RailMenuHost, useRailFocus, type RailMenuHandlers } from './RailMenuHost';
import { useRowContextMenu, type RowMenuProps } from './useRowContextMenu';
import { RailBrand } from './Wordmark';

/** Section label above the agent rows. */
export const RAIL_LABEL = 'TEAMMATES';

/** Props of AgentRail. */
export interface AgentRailProps extends RailMenuHandlers {
  agents: Agent[];
  selectedId: string;
  onSelect: (id: string) => void;
  /** Ids of agents with unread replies; their rows show a dot. */
  unreadIds?: ReadonlySet<string>;
  /** Pinned to the bottom of the rail. */
  footer?: ReactNode;
}

interface ListProps extends AgentRailProps {
  /** Present when the rows have a context menu. */
  rowProps?: (agentId: string) => RowMenuProps;
}

interface ItemProps {
  agent: Agent;
  selected: boolean;
  unread: boolean;
  onSelect: (id: string) => void;
  menuProps?: RowMenuProps;
}

function RailItem({ agent, selected, unread, onSelect, menuProps }: ItemProps) {
  return (
    <button
      type="button"
      className="rail-item"
      data-agent-id={agent.id}
      data-unread={unread ? '' : undefined}
      aria-haspopup={menuProps ? 'menu' : undefined}
      aria-current={selected ? 'true' : undefined}
      aria-describedby={`rail-model-${agent.id}`}
      onClick={() => onSelect(agent.id)}
      {...menuProps}
    >
      <AgentAvatar agent={agent} />
      <span className="rail-item-text">
        <span className="rail-item-name">{formatHandle(agent.handle)}</span>
        <span className="rail-item-model" aria-hidden="true">
          <ModelBadge agent={agent} compact labelId={`rail-model-${agent.id}`} />
        </span>
      </span>
    </button>
  );
}

function RailList({ agents, selectedId, onSelect, unreadIds, rowProps }: ListProps) {
  return (
    <ul className="rail-list">
      {agents.map((agent) => (
        <li key={agent.id}>
          <RailItem
            agent={agent}
            selected={agent.id === selectedId}
            unread={unreadIds?.has(agent.id) ?? false}
            onSelect={onSelect}
            menuProps={rowProps?.(agent.id)}
          />
        </li>
      ))}
    </ul>
  );
}

function RailSelect({ agents, selectedId, onSelect }: AgentRailProps) {
  return (
    <label className="rail-picker">
      <span className="rail-title">Agent</span>
      <select
        className="rail-select"
        value={selectedId}
        onChange={(event) => onSelect(event.target.value)}
      >
        {agents.map((agent) => (
          <option key={agent.id} value={agent.id}>
            {formatHandle(agent.handle)}
          </option>
        ))}
      </select>
    </label>
  );
}

function hasMenu({ onOpenDetails, onMarkRead, onHide }: RailMenuHandlers): boolean {
  return Boolean(onOpenDetails ?? onMarkRead ?? onHide);
}

/**
 * Agent list: a nav rail on wide screens, a labelled select under 720px. When row actions are
 * given, each row has a context menu (right-click, Shift+F10, ContextMenu key, long-press).
 * @param props - agents, selection, change callback and the optional row actions.
 * @returns the rail.
 */
export function AgentRail(props: AgentRailProps) {
  const nav = useRef<HTMLElement>(null);
  const { target, rowProps, close } = useRowContextMenu();
  const restoreFocus = useRailFocus(nav);
  const enabled = hasMenu(props);
  return (
    <nav ref={nav} className="rail" aria-label="Agents">
      <RailBrand />
      <p className="rail-label">{RAIL_LABEL}</p>
      <RailList {...props} rowProps={enabled ? rowProps : undefined} />
      <RailSelect {...props} />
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
      {props.footer && <div className="rail-footer">{props.footer}</div>}
    </nav>
  );
}
