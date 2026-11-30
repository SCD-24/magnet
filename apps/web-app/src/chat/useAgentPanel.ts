import { useCallback, useEffect, useRef, useState } from 'react';
import { MOBILE_QUERY } from './breakpoints';
import { useMediaQuery } from './useMediaQuery';

/** Id shared by the panel and the controls that open it. */
export const AGENT_PANEL_ID = 'agent-panel';

const APPLE_PLATFORM = /Mac|iPhone|iPad/;
const TRIGGER_SELECTOR = '[data-agent-panel-trigger]';

/** Panel section a control asks to open on. */
export type AgentPanelSection =
  | 'profile'
  | 'model'
  | 'notifications'
  | 'routines'
  | 'computer'
  | 'skills'
  | 'connections'
  | 'permissions'
  | 'delegates';

/** Tab of the agent panel. */
export type AgentPanelTab = 'overview' | 'routines' | 'computer' | 'plans';

const DEFAULT_TAB: AgentPanelTab = 'overview';
/** Lets the selected agent and its tab render before a section is focused. */
const SECTION_FOCUS_DELAY_MS = 50;

/** The tab that holds a section. */
export function tabOfSection(section: AgentPanelSection): AgentPanelTab {
  return section === 'routines' || section === 'computer' ? section : DEFAULT_TAB;
}

/**
 * The tab to show: a remembered Plans tab falls back to Overview for an agent without plans.
 * @param tab - the remembered tab.
 * @param hasPlans - whether the agent has a Plans tab.
 * @returns the tab to show.
 */
export function shownTab(tab: AgentPanelTab, hasPlans: boolean): AgentPanelTab {
  return tab === 'plans' && !hasPlans ? DEFAULT_TAB : tab;
}

/** State and controls of the agent panel. */
export interface AgentPanel {
  open: boolean;
  /** Section the panel was opened on; null when opened without one. */
  section: AgentPanelSection | null;
  /** Opens or closes the panel; `opener` receives focus again on close. */
  toggle: (opener?: HTMLElement | null, section?: AgentPanelSection) => void;
  /** Opens the panel on a section, or moves to that section when it is already open. */
  show: (opener: HTMLElement | null, section: AgentPanelSection) => void;
  close: () => void;
  /** True under 640px, where the panel is a full-screen dialog. */
  narrow: boolean;
  /** Tab shown for the selected agent: its last one this session, else Overview. */
  tab: AgentPanelTab;
  /** Shows a tab and remembers it for the selected agent. */
  setTab: (tab: AgentPanelTab) => void;
}

function isApple(): boolean {
  return APPLE_PLATFORM.test(`${navigator.platform} ${navigator.userAgent}`);
}

function isShortcut(event: KeyboardEvent): boolean {
  const modifier = isApple() ? event.metaKey : event.ctrlKey;
  return modifier && event.shiftKey && event.key.toLowerCase() === 'i';
}

function otherModalOpen(): boolean {
  return Array.from(document.querySelectorAll("[aria-modal='true']")).some(
    (element) => !element.closest(`#${AGENT_PANEL_ID}`),
  );
}

/** True while the remote keyboard has focus: Escape then belongs to the remote desktop. */
function remoteKeyboardFocused(event: KeyboardEvent): boolean {
  const target = event.target;
  return (
    target instanceof Element && target.closest(".computer-frame[data-interactive='true']") !== null
  );
}

function restoreFocus(opener: HTMLElement | null): void {
  const target = opener?.isConnected
    ? opener
    : document.querySelector<HTMLElement>(TRIGGER_SELECTOR);
  target?.focus();
}

/** Last tab per agent, kept in memory for the session (not persisted). */
function useAgentTabs(agentId: string) {
  const [tabs, setTabs] = useState<Record<string, AgentPanelTab>>({});
  const idRef = useRef(agentId);
  idRef.current = agentId;
  const setTab = useCallback((tab: AgentPanelTab) => {
    setTabs((prev) => ({ ...prev, [idRef.current]: tab }));
  }, []);
  return { tab: tabs[agentId] ?? DEFAULT_TAB, setTab };
}

function usePanelState(setTab: (tab: AgentPanelTab) => void) {
  const [open, setOpen] = useState(false);
  const [section, setSection] = useState<AgentPanelSection | null>(null);
  const openRef = useRef(false);
  const opener = useRef<HTMLElement | null>(null);
  const close = useCallback(() => {
    openRef.current = false;
    setOpen(false);
    setSection(null);
    restoreFocus(opener.current);
    opener.current = null;
  }, []);
  const toggle = useCallback(
    (from?: HTMLElement | null, on?: AgentPanelSection) => {
      if (openRef.current) return close();
      opener.current = from ?? (document.activeElement as HTMLElement | null);
      openRef.current = true;
      setSection(on ?? null);
      if (on) setTab(tabOfSection(on));
      setOpen(true);
    },
    [close, setTab],
  );
  return { open, section, openRef, toggle, close };
}

/** Focuses a section of the open panel once its tab has rendered. */
function focusSection(section: AgentPanelSection): void {
  window.setTimeout(() => {
    document
      .querySelector<HTMLElement>(`#${AGENT_PANEL_ID} [data-panel-section='${section}']`)
      ?.focus();
  }, SECTION_FOCUS_DELAY_MS);
}

function usePanelKeys(openRef: { current: boolean }, toggle: () => void, close: () => void): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (isShortcut(event)) {
        event.preventDefault();
        toggle();
      } else if (event.key === 'Escape' && openRef.current) {
        if (!event.defaultPrevented && !otherModalOpen() && !remoteKeyboardFocused(event)) close();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [openRef, toggle, close]);
}

/**
 * Open state of the agent panel with focus restore, the Cmd/Ctrl+Shift+I shortcut and Escape.
 * Opening on a section shows the tab that holds it; otherwise each agent keeps its last tab.
 * @param agentId - selected agent, whose last tab is remembered; defaults to a shared key.
 * @returns the open flag, opening section, toggle and close callbacks, the tab and whether the viewport is narrow.
 */
export function useAgentPanel(agentId = ''): AgentPanel {
  const narrow = useMediaQuery(MOBILE_QUERY);
  const { tab, setTab } = useAgentTabs(agentId);
  const { open, section, openRef, toggle, close } = usePanelState(setTab);
  usePanelKeys(openRef, toggle, close);
  const show = useCallback(
    (from: HTMLElement | null, on: AgentPanelSection) => {
      if (!openRef.current) return toggle(from, on);
      // After the render that selects the agent, so the tab is remembered for that agent.
      window.setTimeout(() => setTab(tabOfSection(on)), 0);
      focusSection(on);
    },
    [openRef, toggle, setTab],
  );
  return { open, section, toggle, show, close, narrow, tab, setTab };
}
