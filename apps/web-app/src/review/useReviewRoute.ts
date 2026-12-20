import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { subscribeAddress } from '../settings/useSettingsRoute';

export const REVIEW_PATH = '/review';

const HOME_PATH = '/';
const TRIGGER = '[data-account-menu-trigger]';

function atReview(): boolean {
  return window.location.pathname === REVIEW_PATH;
}

export interface ReviewRoute {
  open: boolean;
  show: () => void;
  hide: () => void;
  leave: () => void;
}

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

export function useReviewRoute(enabled: boolean): ReviewRoute {
  const [at, setAt] = useState(atReview);
  const keepFocus = useRef(false);
  const open = enabled && at;
  useEffect(() => {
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
    keepFocus.current = open;
    hide();
  }, [hide, open]);
  return { open, show, hide, leave };
}
