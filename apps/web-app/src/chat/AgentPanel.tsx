import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import type { Agent } from '../api';
import { trapTab } from '../a11y/focusTrap';
import { AgentAvatar } from './AgentAvatar';
import { agentRoleTitle } from './agentLogo';
import { formatHandle } from './handle';
import { AGENT_PANEL_ID, type AgentPanelSection } from './useAgentPanel';

/** Props of AgentPanel. */
export interface AgentPanelProps {
  agent: Agent;
  /** True under 720px: render a full-screen modal dialog instead of a side panel. */
  narrow: boolean;
  onClose: () => void;
  /** Section to focus on mount; without one the close button is focused. */
  section?: AgentPanelSection;
  /** Panel body; reserved for the model picker and notification settings. */
  children?: ReactNode;
}

function useTabTrap(ref: RefObject<HTMLElement>, active: boolean): void {
  useEffect(() => {
    if (!active) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Tab') trapTab(event, ref.current);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [ref, active]);
}

/** Focuses the requested section inside the panel on mount, else the close button. */
function useInitialFocus(closeButton: RefObject<HTMLElement>, section?: AgentPanelSection): void {
  useEffect(() => {
    const target = section
      ? document.querySelector<HTMLElement>(`#${AGENT_PANEL_ID} [data-panel-section='${section}']`)
      : null;
    (target ?? closeButton.current)?.focus();
    // Mount only: the panel follows agent changes without stealing focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

function PanelContent({ agent, narrow, onClose, section, children }: AgentPanelProps) {
  const closeButton = useRef<HTMLButtonElement>(null);
  useInitialFocus(closeButton, section);
  return (
    <>
      <header className="agent-panel-header">
        <button
          ref={closeButton}
          type="button"
          className="agent-panel-close"
          aria-label={narrow ? 'Back to conversation' : 'Close agent panel'}
          onClick={onClose}
        >
          <span aria-hidden="true">{narrow ? '←' : '×'}</span>
        </button>
        <AgentAvatar agent={agent} />
        <div className="agent-panel-identity">
          <p className="agent-panel-handle">{formatHandle(agent.handle)}</p>
          <p className="agent-panel-title">{agentRoleTitle(agent)}</p>
        </div>
      </header>
      <div className="agent-panel-body">{children}</div>
    </>
  );
}

/**
 * Right-side details panel for the selected agent; a modal dialog sheet with a Tab trap when narrow.
 * Focus moves to the requested section, else the close button, on mount and is not moved again when the agent changes.
 * @param props - agent, narrow flag, close callback and optional body content.
 * @returns the panel.
 */
export function AgentPanel(props: AgentPanelProps) {
  const label = `${formatHandle(props.agent.handle)} details`;
  const sheet = useRef<HTMLDivElement>(null);
  useTabTrap(sheet, props.narrow);
  if (!props.narrow) {
    return (
      <aside id={AGENT_PANEL_ID} className="agent-panel" aria-label={label}>
        <PanelContent {...props} />
      </aside>
    );
  }
  return (
    <div
      id={AGENT_PANEL_ID}
      ref={sheet}
      className="agent-panel"
      role="dialog"
      aria-modal="true"
      aria-label={label}
    >
      <PanelContent {...props} />
    </div>
  );
}
