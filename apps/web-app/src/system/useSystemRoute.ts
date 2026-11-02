import { useCallback, useEffect, useRef, useState } from 'react';

/** Path of the System view. */
export const SYSTEM_PATH = '/system';

const HOME_PATH = '/';
const TRIGGER = '[data-account-menu-trigger]';

function atSystem(): boolean {
  return window.location.pathname === SYSTEM_PATH;
}

/** Open state and controls of the System view. */
export interface SystemRoute {
  open: boolean;
  show: () => void;
  /** Back to the chat; focus returns to the account menu button. */
  hide: () => void;
}

/**
 * Whether the app is on `/system`, kept in step with the address bar (history entries, back and
 * forward). Leaving the view returns focus to the account menu button.
 * @param enabled - false when there is no signed-in session; the path is then ignored.
 * @returns the open flag and the controls.
 */
export function useSystemRoute(enabled: boolean): SystemRoute {
  const [at, setAt] = useState(atSystem);
  const wasOpen = useRef(false);
  const open = enabled && at;
  useEffect(() => {
    const sync = (): void => setAt(atSystem());
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  useEffect(() => {
    if (wasOpen.current && !open) document.querySelector<HTMLElement>(TRIGGER)?.focus();
    wasOpen.current = open;
  }, [open]);
  const show = useCallback(() => {
    if (!atSystem()) window.history.pushState({}, '', SYSTEM_PATH);
    setAt(true);
  }, []);
  const hide = useCallback(() => {
    if (atSystem()) window.history.pushState({}, '', HOME_PATH);
    setAt(false);
  }, []);
  return { open, show, hide };
}
