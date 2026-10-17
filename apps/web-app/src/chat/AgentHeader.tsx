import type { Agent } from '../api';
import { formatHandle } from './handle';
import { ModelBadge } from './ModelBadge';
import { modelLabel } from './modelLabel';
import { AGENT_PANEL_ID, type AgentPanelSection } from './useAgentPanel';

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

/**
 * The chat header: the agent name, a model badge button that opens the agent panel on its Model
 * section, and a ghost icon button on the right that toggles the panel.
 * @param props - the selected agent, panel state and toggle callback.
 * @returns the header.
 */
export function AgentHeader({ agent, open, onToggle }: AgentHeaderProps) {
  const model = modelLabel(agent);
  return (
    <header className="chat-header">
      <h2 className="chat-header-name">{formatHandle(agent.handle)}</h2>
      <button
        {...triggerProps(open)}
        className="chat-header-model"
        aria-label={`Model: ${model}`}
        onClick={(e) => onToggle(e.currentTarget, 'model')}
      >
        <ModelBadge agent={agent} />
      </button>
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
