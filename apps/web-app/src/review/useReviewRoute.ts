import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { subscribeAddress } from '../settings/useSettingsRoute';

/** Path of the Review view. */
export const REVIEW_PATH = '/review';

const HOME_PATH = '/';
const TRIGGER = '[data-account-menu-trigger]';

function atReview(): boolean {
  return window.location.pathname === REVIEW_PATH;
}

/** Open state and controls of the Review view. */
export interface ReviewRoute {
  open: boolean;
  show: () => void;
  /** Back to the chat; focus returns to the account menu button. */
  hide: () => void;
  /** Back to the chat without moving focus, for when the chat takes it (an agent is opened). */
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
 * Whether the app is on `/review`, kept in step with the address bar (history entries, back and
 * forward). Leaving the view returns focus to the account menu button.
 * @param enabled - false when there is no signed-in session; the path is then ignored.
 * @returns the open flag and the controls.
 */
export function useReviewRoute(enabled: boolean): ReviewRoute {
  const [at, setAt] = useState(atReview);
  const keepFocus = useRef(false);
  const open = enabled && at;
  useEffect(() => {
    // In-app moves to another page (e.g. Settings) close this view too.
    return subscribeAddress(() => setAt(atReview()));
  }, []);
  useFocusTriggerOnClose(open, keepFocus);
  const show = useCallback(() => {
    if (!atReview()) window.history.pushState({}, '', REVIEW_PATH);
    setAt(true);
  }, []);
  const hide = useCallback(() => {
    if (atReview()) window.history.pushState({}, '', HOME_PATH);
    setAt(false);
  }, []);
  const leave = useCallback(() => {
    // Only a view that is open now closes, and only its close may skip the focus move.
    keepFocus.current = open;
    hide();
  }, [hide, open]);
  return { open, show, hide, leave };
}
