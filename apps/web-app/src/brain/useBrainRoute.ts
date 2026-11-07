import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';

/** Path of the Brain view. */
export const BRAIN_PATH = '/brain';

const HOME_PATH = '/';
const TRIGGER = '[data-account-menu-trigger]';

function atBrain(): boolean {
  return window.location.pathname === BRAIN_PATH;
}

/** Open state and controls of the Brain view. */
export interface BrainRoute {
  open: boolean;
  show: () => void;
  /** Back to the chat; focus returns to the account menu button. */
  hide: () => void;
  /** Back to the chat without moving focus, for when the chat takes it (another page is opened). */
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
 * Whether the app is on `/brain`, kept in step with the address bar (history entries, back and
 * forward). Leaving the view returns focus to the account menu button.
 * @param enabled - false when there is no signed-in session; the path is then ignored.
 * @returns the open flag and the controls.
 */
export function useBrainRoute(enabled: boolean): BrainRoute {
  const [at, setAt] = useState(atBrain);
  const keepFocus = useRef(false);
  const open = enabled && at;
  useEffect(() => {
    const sync = (): void => setAt(atBrain());
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  useFocusTriggerOnClose(open, keepFocus);
  const show = useCallback(() => {
    if (!atBrain()) window.history.pushState({}, '', BRAIN_PATH);
    setAt(true);
  }, []);
  const hide = useCallback(() => {
    if (atBrain()) window.history.pushState({}, '', HOME_PATH);
    setAt(false);
  }, []);
  const leave = useCallback(() => {
    // Only a view that is open now closes, and only its close may skip the focus move.
    keepFocus.current = open;
    hide();
  }, [hide, open]);
  return { open, show, hide, leave };
}
