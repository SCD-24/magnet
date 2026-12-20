import { useCallback, useEffect, useRef, useState } from 'react';
import { MOBILE_QUERY } from './breakpoints';
import { useMediaQuery } from './useMediaQuery';

export const AGENT_PANEL_ID = 'agent-panel';

const APPLE_PLATFORM = /Mac|iPhone|iPad/;
const TRIGGER_SELECTOR = '[data-agent-panel-trigger]';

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

export type AgentPanelTab = 'overview' | 'routines' | 'computer' | 'plans';

const DEFAULT_TAB: AgentPanelTab = 'overview';
const SECTION_FOCUS_DELAY_MS = 50;

export function tabOfSection(section: AgentPanelSection): AgentPanelTab {
  return section === 'routines' || section === 'computer' ? section : DEFAULT_TAB;
}

export function shownTab(tab: AgentPanelTab, hasPlans: boolean): AgentPanelTab {
  return tab === 'plans' && !hasPlans ? DEFAULT_TAB : tab;
}

export interface AgentPanel {
  open: boolean;
  section: AgentPanelSection | null;
  toggle: (opener?: HTMLElement | null, section?: AgentPanelSection) => void;
  show: (opener: HTMLElement | null, section: AgentPanelSection) => void;
  close: () => void;
  narrow: boolean;
  tab: AgentPanelTab;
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

export function useAgentPanel(agentId = ''): AgentPanel {
  const narrow = useMediaQuery(MOBILE_QUERY);
  const { tab, setTab } = useAgentTabs(agentId);
  const { open, section, openRef, toggle, close } = usePanelState(setTab);
  usePanelKeys(openRef, toggle, close);
  const show = useCallback(
    (from: HTMLElement | null, on: AgentPanelSection) => {
      if (!openRef.current) return toggle(from, on);
      window.setTimeout(() => setTab(tabOfSection(on)), 0);
      focusSection(on);
    },
    [openRef, toggle, setTab],
  );
  return { open, section, toggle, show, close, narrow, tab, setTab };
}
