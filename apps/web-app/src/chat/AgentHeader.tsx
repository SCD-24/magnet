import type { Agent } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { formatHandle } from './handle';
import { AGENT_PANEL_ID, type AgentPanelSection } from './useAgentPanel';

const DEFAULT_MODEL = 'Default model';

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

/**
 * Chat header with the agent name and model badge, both buttons that toggle the agent panel.
 * The badge opens the panel on its Model section; the name opens it without a section.
 * @param props - the selected agent, panel state and toggle callback.
 * @returns the header.
 */
export function AgentHeader({ agent, open, onToggle }: AgentHeaderProps) {
  const model = agent.model_id ?? DEFAULT_MODEL;
  const trigger = triggerProps(open);
  return (
    <header className="chat-header">
      <button {...trigger} className="chat-header-name" onClick={(e) => onToggle(e.currentTarget)}>
        <AgentAvatar agent={agent} />
        <span>{formatHandle(agent.handle)}</span>
      </button>
      <button
        {...trigger}
        className="chat-header-model"
        aria-label={`Model: ${model}`}
        onClick={(e) => onToggle(e.currentTarget, 'model')}
      >
        {model}
      </button>
    </header>
  );
}
