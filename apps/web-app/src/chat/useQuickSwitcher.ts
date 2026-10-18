import { useCallback, useEffect, useRef, useState } from 'react';
import { loadRecents, saveRecents, withRecent } from './quickSwitcherRecents';

/** Marker attribute of the quick switcher's own dialog. */
export const QUICK_SWITCHER_DIALOG_SELECTOR = '[data-quick-switcher]';

const OTHER_MODAL = `[aria-modal='true']:not(${QUICK_SWITCHER_DIALOG_SELECTOR})`;
const COMPOSER = "textarea[aria-label='Message']";

/**
 * Whether the platform uses Cmd rather than Ctrl.
 * @returns true on Apple platforms.
 */
export function isMac(): boolean {
  const nav = window.navigator;
  return /mac|iphone|ipad|ipod/i.test(nav.platform || nav.userAgent || '');
}

/**
 * Label of the shortcut for this platform.
 * @returns '⌘K' on mac, 'Ctrl+K' elsewhere.
 */
export function shortcutLabel(): string {
  return isMac() ? '⌘K' : 'Ctrl+K';
}

function isShortcut(event: KeyboardEvent): boolean {
  if (event.key.toLowerCase() !== 'k' || event.repeat) return false;
  if (event.shiftKey || event.altKey) return false;
  return isMac() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

function isBlocked(): boolean {
  if (document.querySelector(OTHER_MODAL)) return true;
  return Boolean(document.activeElement?.closest('[data-interactive="true"]'));
}

/** Options of {@link useQuickSwitcher}. */
export interface HideOptions {
  /** Focus the composer instead of the previously focused element. */
  focusComposer?: boolean;
}

/**
 * Open state, Cmd/Ctrl+K shortcut, recents and focus restore of the quick switcher.
 * @param options - scope is the username recents are stored under.
 * @returns the state and its controls.
 */
export function useQuickSwitcher({ scope }: { scope: string }) {
  const { recents, pushRecent } = useRecents(scope);
  const { open, show, hide, toggle } = useOpenState();
  useShortcut(toggle);
  return { open, show, hide, toggle, recents, pushRecent };
}

function useRecents(scope: string) {
  const [recents, setRecents] = useState<string[]>(() => loadRecents(scope));
  useEffect(() => setRecents(loadRecents(scope)), [scope]);
  const pushRecent = useCallback(
    (id: string) =>
      setRecents((current) => {
        const next = withRecent(current, id);
        saveRecents(scope, next);
        return next;
      }),
    [scope],
  );
  return { recents, pushRecent };
}

function useShortcut(toggle: () => void): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isShortcut(event) || isBlocked()) return;
      event.preventDefault();
      toggle();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [toggle]);
}

function useOpenState() {
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  const origin = useRef<Element | null>(null);

  const show = useCallback(() => {
    if (!openRef.current) origin.current = document.activeElement;
    openRef.current = true;
    setOpen(true);
  }, []);
  const hide = useCallback((options?: HideOptions) => {
    openRef.current = false;
    setOpen(false);
    const composer = options?.focusComposer ? document.querySelector<HTMLElement>(COMPOSER) : null;
    const target = composer ?? origin.current;
    if (target instanceof HTMLElement && document.contains(target)) target.focus();
    origin.current = null;
  }, []);
  const toggle = useCallback(() => (openRef.current ? hide() : show()), [hide, show]);
  return { open, show, hide, toggle };
}
