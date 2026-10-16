import type { Agent } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { formatHandle } from './handle';
import { AGENT_PANEL_ID } from './useAgentPanel';

const DEFAULT_MODEL = 'Default model';

/** Props of AgentHeader. */
export interface AgentHeaderProps {
  agent: Agent;
  /** Whether the agent panel is open. */
  open: boolean;
  /** Opens or closes the panel; receives the clicked button so focus can return to it. */
  onToggle: (opener: HTMLElement) => void;
}

/**
 * Chat header with the agent name and model badge, both buttons that toggle the agent panel.
 * The badge is display-only; the model picker stays in settings.
 * @param props - the selected agent, panel state and toggle callback.
 * @returns the header.
 */
export function AgentHeader({ agent, open, onToggle }: AgentHeaderProps) {
  const model = agent.model_id ?? DEFAULT_MODEL;
  const trigger = {
    type: 'button' as const,
    'data-agent-panel-trigger': '',
    'aria-expanded': open,
    'aria-controls': AGENT_PANEL_ID,
    onClick: (event: { currentTarget: HTMLElement }) => onToggle(event.currentTarget),
  };
  return (
    <header className="chat-header">
      <button {...trigger} className="chat-header-name">
        <AgentAvatar agent={agent} />
        <span>{formatHandle(agent.handle)}</span>
      </button>
      <button {...trigger} className="chat-header-model" aria-label={`Model: ${model}`}>
        {model}
      </button>
    </header>
  );
}
