import { useCallback, useEffect, useRef, useState } from 'react';

/** Path of the Admin view. */
export const ADMIN_PATH = '/admin';

const HOME_PATH = '/';
const TRIGGER = '[data-account-menu-trigger]';

function atAdmin(): boolean {
  return window.location.pathname === ADMIN_PATH;
}

/** Open state and controls of the Admin view. */
export interface AdminRoute {
  open: boolean;
  show: () => void;
  /** Back to the chat; focus returns to the account menu button. */
  hide: () => void;
}

/**
 * Whether the app is on `/admin`, kept in step with the address bar.
 * @param enabled - false when there is no signed-in session; the path is then ignored.
 * @returns the open flag and the controls.
 */
export function useAdminRoute(enabled: boolean): AdminRoute {
  const [at, setAt] = useState(atAdmin);
  const wasOpen = useRef(false);
  const open = enabled && at;
  useEffect(() => {
    const sync = (): void => setAt(atAdmin());
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  useEffect(() => {
    if (wasOpen.current && !open) document.querySelector<HTMLElement>(TRIGGER)?.focus();
    wasOpen.current = open;
  }, [open]);
  const show = useCallback(() => {
    if (!atAdmin()) window.history.pushState({}, '', ADMIN_PATH);
    setAt(true);
  }, []);
  const hide = useCallback(() => {
    if (atAdmin()) window.history.pushState({}, '', HOME_PATH);
    setAt(false);
  }, []);
  return { open, show, hide };
}
