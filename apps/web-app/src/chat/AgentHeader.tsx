import { useState } from 'react';
import type { Agent } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { markStateText, type AgentMarkState } from './AgentMark';
import { activityAnnouncement } from './railAnnounce';
import { formatHandle } from './handle';
import { ModelBadge } from './ModelBadge';
import { modelLabel } from './modelLabel';
import { AGENT_PANEL_ID, type AgentPanelSection } from './useAgentPanel';
import { RAIL_DRAWER_ID } from './useRailDrawer';

/** Props of AgentHeader. */
export interface AgentHeaderProps {
  agent: Agent;
  /** Whether the agent panel is open. */
  open: boolean;
  /**
   * Opens or closes the panel; receives the clicked button so focus can return to it,
   * and the section to open on when the control targets one.
   */
  onToggle: (opener: HTMLElement, section?: AgentPanelSection) => void;
  /**
   * Opens the agent drawer. Given only in the mobile layout, where it adds a menu button and the
   * agent's avatar to the header; receives the clicked button so focus can return to it.
   */
  onMenu?: (opener: HTMLElement) => void;
  /** Whether the agent drawer is open. */
  menuOpen?: boolean;
  /** Starts a fresh thread with the agent. Given only when the open thread has messages. */
  onNewChat?: () => void;
  /** What the agent is doing; moves the avatar the mobile header shows. Absent: still. */
  state?: AgentMarkState;
}

/** Attributes shared by the header buttons that toggle the agent panel. */
function triggerProps(open: boolean) {
  return {
    type: 'button' as const,
    'data-agent-panel-trigger': '',
    'aria-expanded': open,
    'aria-controls': AGENT_PANEL_ID,
  };
}

function PanelIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <rect
        x="1.5"
        y="2.5"
        width="13"
        height="11"
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path d="M10 2.5v11" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

function MenuIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <path d="M2 4h12M2 8h12M2 12h12" stroke="currentColor" strokeWidth="1.5" fill="none" />
    </svg>
  );
}

function NewChatIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.5" fill="none" />
    </svg>
  );
}

function ModelButton({
  agent,
  open,
  onToggle,
}: Pick<AgentHeaderProps, 'agent' | 'open' | 'onToggle'>) {
  return (
    <button
      {...triggerProps(open)}
      className="chat-header-model"
      aria-label={`Model: ${modelLabel(agent)}`}
      onClick={(e) => onToggle(e.currentTarget, 'model')}
    >
      <ModelBadge agent={agent} />
    </button>
  );
}

function NewChatButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="chat-header-new" aria-label="New chat" onClick={onClick}>
      <NewChatIcon />
    </button>
  );
}

/** Mobile only: the button that opens the agent drawer, then the agent's avatar. */
interface MenuButtonProps {
  agent: Agent;
  open: boolean;
  onMenu: (opener: HTMLElement) => void;
  state?: AgentMarkState;
}

function MenuButton({ agent, open, onMenu, state }: MenuButtonProps) {
  return (
    <>
      <button
        type="button"
        className="chat-header-menu"
        data-rail-drawer-trigger=""
        aria-label="Open agent list"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={RAIL_DRAWER_ID}
        onClick={(e) => onMenu(e.currentTarget)}
      >
        <MenuIcon />
      </button>
      <AgentAvatar agent={agent} state={state} />
    </>
  );
}

/** The state in words for screen readers, right after the name: 'Status: working'. Not live. */
function StateText({ state }: { state?: AgentMarkState }) {
  const text = markStateText(state);
  return text ? <span className="visually-hidden">{'Status: ' + text}</span> : null;
}

/**
 * Polite live region, always present, with text only while the agent waits for the user or failed.
 * The one exception is a `blocked` the agent already has when the header mounts or switches to it:
 * selecting the agent clears it, so saying it would speak a stale state.
 */
function StateLive({ handle, state }: { handle: string; state?: AgentMarkState }) {
  const [seen, setSeen] = useState({ handle, state, changed: false });
  if (seen.handle !== handle) setSeen({ handle, state, changed: false });
  else if (seen.state !== state) setSeen({ handle, state, changed: true });
  const stale = state === 'blocked' && !seen.changed;
  return (
    <span className="visually-hidden" role="status">
      {stale ? undefined : activityAnnouncement(handle, state)}
    </span>
  );
}

/**
 * The chat header: the agent name, a model badge button that opens the agent panel on its Model
 * section, and a ghost icon button on the right that toggles the panel. In the mobile layout a
 * menu button and the agent's avatar lead the header. Once the thread has messages, a New chat
 * button starts a fresh thread.
 * @param props - the selected agent, panel state, toggle callback and the optional drawer and
 * new-chat controls.
 * @returns the header.
 */
export function AgentHeader(props: AgentHeaderProps) {
  const { agent, open, onToggle, onMenu, menuOpen = false, onNewChat, state } = props;
  return (
    <header className="chat-header">
      {onMenu && <MenuButton agent={agent} open={menuOpen} onMenu={onMenu} state={state} />}
      <h2 className="chat-header-name">{formatHandle(agent.handle)}</h2>
      <StateText state={state} />
      <StateLive handle={formatHandle(agent.handle)} state={state} />
      <ModelButton agent={agent} open={open} onToggle={onToggle} />
      {onNewChat && <NewChatButton onClick={onNewChat} />}
      <button
        {...triggerProps(open)}
        className="chat-header-toggle"
        aria-label="Agent details"
        onClick={(e) => onToggle(e.currentTarget)}
      >
        <PanelIcon />
      </button>
    </header>
  );
}
