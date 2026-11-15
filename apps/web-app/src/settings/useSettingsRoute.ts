import { useCallback, useEffect, useRef, useSyncExternalStore, type MutableRefObject } from 'react';
import {
  SETTINGS_PAGES,
  legacyRedirect,
  settingsPageAt,
  type SettingsPageId,
} from './settingsRoutes';

const HOME_PATH = '/';
const TRIGGER = '[data-account-menu-trigger]';
/** The event that announces an address change made without a popstate. */
const ROUTE_EVENT = 'brain-route-change';

const addressSnapshot = (): string =>
  window.location.pathname + window.location.search + window.location.hash;

/**
 * Subscribes to address changes: back/forward, hash changes and in-app navigation.
 * @param notify - called on each change.
 * @returns the unsubscribe function.
 */
export function subscribeAddress(notify: () => void): () => void {
  const events = ['popstate', 'hashchange', ROUTE_EVENT];
  events.forEach((name) => window.addEventListener(name, notify));
  return () => events.forEach((name) => window.removeEventListener(name, notify));
}

/** Tells every address subscriber that the address changed without a popstate. */
export function announceAddress(): void {
  window.dispatchEvent(new Event(ROUTE_EVENT));
}

/** The settings path the address shows, after any legacy redirect; undefined when none. */
function currentPage(): SettingsPageId | undefined {
  const { pathname, hash } = window.location;
  return settingsPageAt(legacyRedirect(pathname, hash) ?? pathname)?.id;
}

/** Rewrites a legacy address in place (no history entry), keeping its query and hash. */
function applyLegacyRedirect(): void {
  const { pathname, search, hash } = window.location;
  const target = legacyRedirect(pathname, hash);
  if (target === undefined) return;
  window.history.replaceState(window.history.state, '', target + search + hash);
  announceAddress();
}

/**
 * The address of a settings page, optionally on one row.
 * @param page - the page.
 * @param hash - row id or hash, with or without `#`.
 * @returns the path plus hash.
 */
export function settingsHref(page: SettingsPageId, hash?: string): string {
  const path = SETTINGS_PAGES.find((candidate) => candidate.id === page)?.path ?? HOME_PATH;
  return path + (hash ? `#${hash.replace(/^#/, '')}` : '');
}

/**
 * Opens a settings page (a new history entry unless the address is already there).
 * @param page - the page to open.
 * @param hash - optional row id or hash, with or without `#`.
 */
export function openSettingsPage(page: SettingsPageId, hash?: string): void {
  const url = settingsHref(page, hash);
  const { pathname, hash: current } = window.location;
  if (pathname + current !== url) window.history.pushState({}, '', url);
  announceAddress();
}

/** Open page and controls of the settings area. */
export interface SettingsRoute {
  page: SettingsPageId | undefined;
  /** Opens a page, optionally on one row (hash, with or without `#`). */
  show: (page: SettingsPageId, hash?: string) => void;
  /** Back to the chat; focus returns to the account menu button. */
  hide: () => void;
  /** Back to the chat without moving focus, for when something else takes it. */
  leave: () => void;
}

/** Moves focus to the account menu button when the area closes, unless `keepFocus` is set. */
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

function hideSettings(): void {
  if (currentPage() !== undefined) window.history.pushState({}, '', HOME_PATH);
  announceAddress();
}

/**
 * Which settings page the app is on, kept in step with the address bar. Old paths (`/system`,
 * `/brain`, `/settings#tab`, ...) are rewritten in place to their page. Leaving the area returns
 * focus to the account menu button, unless it was left with `leave`.
 * @param enabled - false when there is no signed-in session; the path is then ignored.
 * @returns the open page and the controls.
 */
export function useSettingsRoute(enabled: boolean): SettingsRoute {
  const address = useSyncExternalStore(subscribeAddress, addressSnapshot);
  const keepFocus = useRef(false);
  const page = enabled ? currentPage() : undefined;
  useEffect(() => {
    if (enabled) applyLegacyRedirect();
  }, [enabled, address]);
  useFocusTriggerOnClose(page !== undefined, keepFocus);
  const open = page !== undefined;
  const leave = useCallback(() => {
    // Only an area that is open now closes, and only its close may skip the focus move.
    keepFocus.current = open;
    hideSettings();
  }, [open]);
  return { page, show: openSettingsPage, hide: hideSettings, leave };
}
