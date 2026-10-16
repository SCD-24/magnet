import { useCallback, useEffect, useRef, useState } from 'react';

/** Id shared by the panel and the controls that open it. */
export const AGENT_PANEL_ID = 'agent-panel';

const NARROW_QUERY = '(max-width: 720px)';
const APPLE_PLATFORM = /Mac|iPhone|iPad/;
const TRIGGER_SELECTOR = '[data-agent-panel-trigger]';

/** Panel section a control asks to open on. */
export type AgentPanelSection = 'model' | 'notifications';

/** State and controls of the agent panel. */
export interface AgentPanel {
  open: boolean;
  /** Section the panel was opened on; null when opened without one. */
  section: AgentPanelSection | null;
  /** Opens or closes the panel; `opener` receives focus again on close. */
  toggle: (opener?: HTMLElement | null, section?: AgentPanelSection) => void;
  close: () => void;
  /** True under 720px, where the panel is a full-screen dialog. */
  narrow: boolean;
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

function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => window.matchMedia?.(NARROW_QUERY).matches ?? false);
  useEffect(() => {
    const query = window.matchMedia?.(NARROW_QUERY);
    if (!query) return undefined;
    const onChange = (event: MediaQueryListEvent): void => setNarrow(event.matches);
    setNarrow(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return narrow;
}

function restoreFocus(opener: HTMLElement | null): void {
  const target = opener?.isConnected
    ? opener
    : document.querySelector<HTMLElement>(TRIGGER_SELECTOR);
  target?.focus();
}

function usePanelState() {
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
      setOpen(true);
    },
    [close],
  );
  return { open, section, openRef, toggle, close };
}

function usePanelKeys(openRef: { current: boolean }, toggle: () => void, close: () => void): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (isShortcut(event)) {
        event.preventDefault();
        toggle();
      } else if (event.key === 'Escape' && openRef.current) {
        if (!event.defaultPrevented && !otherModalOpen()) close();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [openRef, toggle, close]);
}

/**
 * Open state of the agent panel with focus restore, the Cmd/Ctrl+Shift+I shortcut and Escape.
 * @returns the open flag, opening section, toggle and close callbacks and whether the viewport is narrow.
 */
export function useAgentPanel(): AgentPanel {
  const narrow = useNarrow();
  const { open, section, openRef, toggle, close } = usePanelState();
  usePanelKeys(openRef, toggle, close);
  return { open, section, toggle, close, narrow };
}
