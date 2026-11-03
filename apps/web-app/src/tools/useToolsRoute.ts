import { useCallback, useEffect, useRef, useState } from 'react';

/** Path of the Tools view. */
export const TOOLS_PATH = '/tools';

const HOME_PATH = '/';
const TRIGGER = '[data-account-menu-trigger]';

function atTools(): boolean {
  return window.location.pathname === TOOLS_PATH;
}

/** Open state and controls of the Tools view. */
export interface ToolsRoute {
  open: boolean;
  show: () => void;
  /** Back to the chat; focus returns to the account menu button. */
  hide: () => void;
}

/**
 * Whether the app is on `/tools`, kept in step with the address bar (history entries, back and
 * forward). Leaving the view returns focus to the account menu button.
 * @param enabled - false when there is no signed-in session; the path is then ignored.
 * @returns the open flag and the controls.
 */
export function useToolsRoute(enabled: boolean): ToolsRoute {
  const [at, setAt] = useState(atTools);
  const wasOpen = useRef(false);
  const open = enabled && at;
  useEffect(() => {
    const sync = (): void => setAt(atTools());
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  useEffect(() => {
    if (wasOpen.current && !open) document.querySelector<HTMLElement>(TRIGGER)?.focus();
    wasOpen.current = open;
  }, [open]);
  const show = useCallback(() => {
    if (!atTools()) window.history.pushState({}, '', TOOLS_PATH);
    setAt(true);
  }, []);
  const hide = useCallback(() => {
    if (atTools()) window.history.pushState({}, '', HOME_PATH);
    setAt(false);
  }, []);
  return { open, show, hide };
}
