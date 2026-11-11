import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';

/** Path of the Computer view. */
export const COMPUTER_PATH = '/computer';

const HOME_PATH = '/';
const TRIGGER = '[data-account-menu-trigger]';

function atComputer(): boolean {
  return window.location.pathname === COMPUTER_PATH;
}

/** Open state and controls of the Computer view. */
export interface ComputerRoute {
  open: boolean;
  show: () => void;
  /** Back to the chat; focus returns to the account menu button. */
  hide: () => void;
  /** Closes without moving focus, for when another page opens in its place (Shared files). */
  leave: () => void;
}

/** Moves focus to the account menu button when the view closes, unless `keepFocus` is set. */
function useFocusTriggerOnClose(open: boolean, keepFocus: MutableRefObject<boolean>): void {
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open && !keepFocus.current) {
      document.querySelector<HTMLElement>(TRIGGER)?.focus();
    }
    keepFocus.current = false;
    wasOpen.current = open;
  }, [open, keepFocus]);
}

/**
 * Whether the app is on `/computer`, kept in step with the address bar (history entries, back and
 * forward). Leaving the view returns focus to the account menu button.
 * @param enabled - false when there is no signed-in session; the path is then ignored.
 * @returns the open flag and the controls.
 */
export function useComputerRoute(enabled: boolean): ComputerRoute {
  const [at, setAt] = useState(atComputer);
  const keepFocus = useRef(false);
  const open = enabled && at;
  useEffect(() => {
    const sync = (): void => setAt(atComputer());
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  useFocusTriggerOnClose(open, keepFocus);
  const show = useCallback(() => {
    if (!atComputer()) window.history.pushState({}, '', COMPUTER_PATH);
    setAt(true);
  }, []);
  const hide = useCallback(() => {
    if (atComputer()) window.history.pushState({}, '', HOME_PATH);
    setAt(false);
  }, []);
  const leave = useCallback(() => {
    keepFocus.current = open;
    hide();
  }, [hide, open]);
  return { open, show, hide, leave };
}
