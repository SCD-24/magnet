import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import type { Agent } from '../api';
import { trapTab } from '../a11y/focusTrap';
import { AgentAvatar } from './AgentAvatar';
import { AgentPanelTabs } from './AgentPanelTabs';
import { agentRoleTitle } from './agentLogo';
import { formatHandle } from './handle';
import { AGENT_PANEL_ID, type AgentPanelSection, type AgentPanelTab } from './useAgentPanel';

/** Props of AgentPanel. */
export interface AgentPanelProps {
  agent: Agent;
  /** True under 640px: render a full-screen modal dialog instead of a side panel. */
  narrow: boolean;
  onClose: () => void;
  /** Section to focus on mount; without one the close button is focused. */
  section?: AgentPanelSection;
  /** Tab to show; defaults to Overview. */
  tab?: AgentPanelTab;
  onTabChange?: (tab: AgentPanelTab) => void;
  /** Overview tab: the model picker and notification settings. */
  overview?: ReactNode;
  /** Routines tab. */
  routines?: ReactNode;
  /** Computer tab. */
  computer?: ReactNode;
  /** Plans tab; without it there is no Plans tab. */
  plans?: ReactNode;
  /** A plan waits on the user: the Plans tab shows a dot and says so. */
  plansNeedYou?: boolean;
}

function useTabTrap(ref: RefObject<HTMLElement | null>, active: boolean): void {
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
function useInitialFocus(
  closeButton: RefObject<HTMLElement | null>,
  section?: AgentPanelSection,
): void {
  useEffect(() => {
    const target = section
      ? document.querySelector<HTMLElement>(`#${AGENT_PANEL_ID} [data-panel-section='${section}']`)
      : null;
    (target ?? closeButton.current)?.focus();
    // Mount only: the panel follows agent changes without stealing focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

function noop(): void {
  // Without a handler the tab stays where the parent put it.
}

const ICON_PATHS = {
  close: 'M4 4l10 10M14 4L4 14',
  back: 'M15 9H3m5-5L3 9l5 5',
};

/** 18px stroke icon drawn in the current text colour. */
function Icon({ name }: { name: keyof typeof ICON_PATHS }) {
  return (
    <svg
      className="agent-panel-icon"
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}

/** Ghost icon button: a close X at the right of the header, or a leading back arrow when narrow. */
function CloseButton({
  narrow,
  onClose,
  buttonRef,
}: Pick<AgentPanelProps, 'narrow' | 'onClose'> & {
  buttonRef: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      className={`button button-icon agent-panel-close${narrow ? ' agent-panel-close-leading' : ''}`}
      aria-label={narrow ? 'Back to conversation' : 'Close agent panel'}
      onClick={onClose}
    >
      <Icon name={narrow ? 'back' : 'close'} />
    </button>
  );
}

function PanelHeader({
  agent,
  narrow,
  close,
}: {
  agent: Agent;
  narrow: boolean;
  close: ReactNode;
}) {
  return (
    <header className="agent-panel-header">
      {narrow && close}
      <AgentAvatar agent={agent} />
      <div className="agent-panel-identity">
        <p className="agent-panel-handle">{formatHandle(agent.handle)}</p>
        <p className="agent-panel-title">{agent.title?.trim() || agentRoleTitle(agent)}</p>
      </div>
      {!narrow && close}
    </header>
  );
}

function PanelContent(props: AgentPanelProps) {
  const { agent, narrow, onClose, section, tab = 'overview', onTabChange } = props;
  const closeButton = useRef<HTMLButtonElement>(null);
  useInitialFocus(closeButton, section);
  const close = <CloseButton narrow={narrow} onClose={onClose} buttonRef={closeButton} />;
  return (
    <>
      <PanelHeader agent={agent} narrow={narrow} close={close} />
      <AgentPanelTabs
        active={tab}
        onSelect={onTabChange ?? noop}
        overview={props.overview}
        routines={props.routines}
        computer={props.computer}
        plans={props.plans}
        plansNeedYou={props.plansNeedYou}
      />
    </>
  );
}

/**
 * Right-side details panel for the selected agent; a modal dialog sheet with a Tab trap when narrow.
 * Focus moves to the requested section, else the close button, on mount and is not moved again when the agent changes.
 * @param props - agent, narrow flag, close callback, active tab and the content of each tab.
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
