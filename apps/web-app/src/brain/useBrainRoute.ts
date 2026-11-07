import { useCallback, useEffect, useRef, useSyncExternalStore, type MutableRefObject } from 'react';

/** Path of the Brain view. */
export const BRAIN_PATH = '/brain';

const HOME_PATH = '/';
const TRIGGER = '[data-account-menu-trigger]';
const LESSON_HASH = '#lesson-';
/** Tells every mounted route instance that the address changed without a popstate. */
const ROUTE_EVENT = 'brain-route-change';

function atBrain(): boolean {
  return window.location.pathname === BRAIN_PATH;
}

/** The lesson id in the address (`/brain#lesson-<id>`), or null. */
function lessonInAddress(): string | null {
  const { hash } = window.location;
  if (!atBrain() || !hash.startsWith(LESSON_HASH)) return null;
  try {
    return decodeURIComponent(hash.slice(LESSON_HASH.length)) || null;
  } catch {
    return null;
  }
}

/** The address as one comparable string, so React can tell when it moved. */
const addressSnapshot = (): string => window.location.pathname + window.location.hash;

function subscribeAddress(notify: () => void): () => void {
  const events = ['popstate', 'hashchange', ROUTE_EVENT];
  events.forEach((name) => window.addEventListener(name, notify));
  return () => events.forEach((name) => window.removeEventListener(name, notify));
}

function pushAddress(url: string): void {
  if (addressSnapshot() !== url) window.history.pushState({}, '', url);
  window.dispatchEvent(new Event(ROUTE_EVENT));
}

/**
 * The lesson the address asks to focus, kept in step with the address bar like the open state.
 * @returns the lesson id, or null when none is named or the view is not on `/brain`.
 */
export function useBrainFocus(): string | null {
  useSyncExternalStore(subscribeAddress, addressSnapshot);
  return lessonInAddress();
}

/** Open state and controls of the Brain view. */
export interface BrainRoute {
  open: boolean;
  /** The lesson to open on the page; null when none is named. Cleared by hide and leave. */
  focusLessonId: string | null;
  /** Opens the view, optionally on one lesson; the id is kept in the address, so a reload keeps it. */
  show: (lessonId?: string) => void;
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
  const keepFocus = useRef(false);
  useSyncExternalStore(subscribeAddress, addressSnapshot);
  const open = enabled && atBrain();
  const focusLessonId = open ? lessonInAddress() : null;
  useFocusTriggerOnClose(open, keepFocus);
  const show = useCallback((lessonId?: string) => {
    const hash = typeof lessonId === 'string' ? LESSON_HASH + encodeURIComponent(lessonId) : '';
    pushAddress(BRAIN_PATH + hash);
  }, []);
  const hide = useCallback(() => {
    if (atBrain()) pushAddress(HOME_PATH);
  }, []);
  const leave = useCallback(() => {
    // Only a view that is open now closes, and only its close may skip the focus move.
    keepFocus.current = open;
    hide();
  }, [hide, open]);
  return { open, focusLessonId, show, hide, leave };
}
