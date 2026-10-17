import { useCallback, useEffect, useRef, useState } from 'react';

/** Path of the Shared files view. */
export const SHARED_PATH = '/shared';

const HOME_PATH = '/';
const TRIGGER = '[data-shared-files-trigger]';

function atShared(): boolean {
  return window.location.pathname === SHARED_PATH;
}

/** Open state and controls of the Shared files view. */
export interface SharedRoute {
  open: boolean;
  show: () => void;
  /** Back to the chat; focus returns to the item that opened the view. */
  hide: () => void;
}

/**
 * Whether the app is on `/shared`, kept in step with the address bar (history entries, back and
 * forward). Leaving the view returns focus to the rail item or link that opened it.
 * @param enabled - false when there is no signed-in session; the path is then ignored.
 * @returns the open flag and the controls.
 */
export function useSharedRoute(enabled: boolean): SharedRoute {
  const [at, setAt] = useState(atShared);
  const wasOpen = useRef(false);
  const open = enabled && at;
  useEffect(() => {
    const sync = (): void => setAt(atShared());
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  useEffect(() => {
    if (wasOpen.current && !open) document.querySelector<HTMLElement>(TRIGGER)?.focus();
    wasOpen.current = open;
  }, [open]);
  const show = useCallback(() => {
    if (!atShared()) window.history.pushState({}, '', SHARED_PATH);
    setAt(true);
  }, []);
  const hide = useCallback(() => {
    if (atShared()) window.history.pushState({}, '', HOME_PATH);
    setAt(false);
  }, []);
  return { open, show, hide };
}
