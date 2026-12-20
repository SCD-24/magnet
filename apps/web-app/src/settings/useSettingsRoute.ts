import { useCallback, useEffect, useRef, useSyncExternalStore, type MutableRefObject } from 'react';
import {
  SETTINGS_PAGES,
  legacyRedirect,
  settingsPageAt,
  type SettingsPageId,
} from './settingsRoutes';

const HOME_PATH = '/';
const TRIGGER = '[data-account-menu-trigger]';
const ROUTE_EVENT = 'brain-route-change';

const addressSnapshot = (): string =>
  window.location.pathname + window.location.search + window.location.hash;

export function subscribeAddress(notify: () => void): () => void {
  const events = ['popstate', 'hashchange', ROUTE_EVENT];
  events.forEach((name) => window.addEventListener(name, notify));
  return () => events.forEach((name) => window.removeEventListener(name, notify));
}

export function announceAddress(): void {
  window.dispatchEvent(new Event(ROUTE_EVENT));
}

function currentPage(): SettingsPageId | undefined {
  const { pathname, hash } = window.location;
  return settingsPageAt(legacyRedirect(pathname, hash) ?? pathname)?.id;
}

function applyLegacyRedirect(): void {
  const { pathname, search, hash } = window.location;
  const target = legacyRedirect(pathname, hash);
  if (target === undefined) return;
  window.history.replaceState(window.history.state, '', target + search + hash);
  announceAddress();
}

export function settingsHref(page: SettingsPageId, hash?: string): string {
  const path = SETTINGS_PAGES.find((candidate) => candidate.id === page)?.path ?? HOME_PATH;
  return path + (hash ? `#${hash.replace(/^#/, '')}` : '');
}

export function openSettingsPage(page: SettingsPageId, hash?: string): void {
  const url = settingsHref(page, hash);
  const { pathname, hash: current } = window.location;
  if (pathname + current !== url) window.history.pushState({}, '', url);
  announceAddress();
}

export interface SettingsRoute {
  page: SettingsPageId | undefined;
  show: (page: SettingsPageId, hash?: string) => void;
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

function hideSettings(): void {
  if (currentPage() !== undefined) window.history.pushState({}, '', HOME_PATH);
  announceAddress();
}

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
    keepFocus.current = open;
    hideSettings();
  }, [open]);
  return { page, show: openSettingsPage, hide: hideSettings, leave };
}
