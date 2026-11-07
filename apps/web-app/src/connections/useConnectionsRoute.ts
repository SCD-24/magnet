import { useCallback, useEffect, useRef, useState } from 'react';

/** Path of the Connections view. */
export const CONNECTIONS_PATH = '/connections';

const HOME_PATH = '/';
const TRIGGER = '[data-account-menu-trigger]';

function atConnections(): boolean {
  return window.location.pathname === CONNECTIONS_PATH;
}

/** Open state and controls of the Connections view. */
export interface ConnectionsRoute {
  open: boolean;
  show: () => void;
  /** Back to the chat; focus returns to the account menu button. */
  hide: () => void;
}

/**
 * Whether the app is on `/connections`, kept in step with the address bar (history entries, back
 * and forward). Leaving the view returns focus to the account menu button.
 * @param enabled - false when there is no signed-in session; the path is then ignored.
 * @returns the open flag and the controls.
 */
export function useConnectionsRoute(enabled: boolean): ConnectionsRoute {
  const [at, setAt] = useState(atConnections);
  const wasOpen = useRef(false);
  const open = enabled && at;
  useEffect(() => {
    const sync = (): void => setAt(atConnections());
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  useEffect(() => {
    if (wasOpen.current && !open) document.querySelector<HTMLElement>(TRIGGER)?.focus();
    wasOpen.current = open;
  }, [open]);
  const show = useCallback(() => {
    if (!atConnections()) window.history.pushState({}, '', CONNECTIONS_PATH);
    setAt(true);
  }, []);
  const hide = useCallback(() => {
    if (atConnections()) window.history.pushState({}, '', HOME_PATH);
    setAt(false);
  }, []);
  return { open, show, hide };
}
