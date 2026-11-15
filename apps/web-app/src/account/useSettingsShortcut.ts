import { useEffect, useRef } from 'react';

const SHORTCUT_KEY = ',';
const MAC_PATTERN = /mac/i;
const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA']);
const CONTENTEDITABLE_SELECTOR = '[contenteditable]:not([contenteditable="false"])';

interface NavigatorWithUAData extends Navigator {
  userAgentData?: { platform?: string };
}

/**
 * Reports whether the host platform is macOS (Cmd is the primary modifier).
 * @returns true when the navigator platform matches /mac/i; false when unavailable.
 */
export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as NavigatorWithUAData;
  const platform = nav.userAgentData?.platform ?? nav.platform ?? '';
  return MAC_PATTERN.test(platform);
}

/**
 * Reports whether a keyboard event originates from a text-editing element.
 * @param target - the event target.
 * @returns true for input, textarea and contenteditable elements (or their descendants).
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (EDITABLE_TAGS.has(target.tagName)) return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return target.closest(CONTENTEDITABLE_SELECTOR) !== null;
}

/**
 * Reports whether a keydown is the Settings shortcut: Cmd+, on mac, Ctrl+, elsewhere.
 * @param event - the keyboard event.
 * @param mac - whether the platform modifier is Cmd.
 * @returns true when the event is exactly the platform modifier plus a comma.
 */
export function isSettingsShortcut(event: KeyboardEvent, mac: boolean): boolean {
  if (event.key !== SHORTCUT_KEY) return false;
  const modifier = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return modifier && !event.altKey && !event.shiftKey && !event.repeat && !event.defaultPrevented;
}

/** Options of {@link useSettingsShortcut}. */
export interface SettingsShortcutOptions {
  /** Whether the shortcut is active (e.g. only when signed in). */
  enabled: boolean;
  /** Whether the Account settings page is already open. */
  open: boolean;
  /** Opens Settings at `/settings/account`. */
  onOpen: () => void;
  /** Platform override; defaults to {@link isMacPlatform}. */
  mac?: boolean;
}

/**
 * Opens Settings (`/settings/account`) on Cmd/Ctrl+, except from text inputs or when the Account
 * page is already open.
 * @param options - enabled/open flags, the open handler and an optional platform override.
 */
export function useSettingsShortcut({
  enabled,
  open,
  onOpen,
  mac = isMacPlatform(),
}: SettingsShortcutOptions): void {
  const openRef = useRef(open);
  const onOpenRef = useRef(onOpen);
  openRef.current = open;
  onOpenRef.current = onOpen;
  useEffect(() => {
    if (!enabled) return undefined;
    const handler = (event: KeyboardEvent): void => {
      if (!isSettingsShortcut(event, mac) || isEditableTarget(event.target)) return;
      event.preventDefault();
      if (!openRef.current) onOpenRef.current();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [enabled, mac]);
}
