import { useEffect, useRef } from 'react';

const SHORTCUT_KEY = ',';
const MAC_PATTERN = /mac/i;
const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA']);
const CONTENTEDITABLE_SELECTOR = '[contenteditable]:not([contenteditable="false"])';

interface NavigatorWithUAData extends Navigator {
  userAgentData?: { platform?: string };
}

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as NavigatorWithUAData;
  const platform = nav.userAgentData?.platform ?? nav.platform ?? '';
  return MAC_PATTERN.test(platform);
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (EDITABLE_TAGS.has(target.tagName)) return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return target.closest(CONTENTEDITABLE_SELECTOR) !== null;
}

export function isSettingsShortcut(event: KeyboardEvent, mac: boolean): boolean {
  if (event.key !== SHORTCUT_KEY) return false;
  const modifier = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return modifier && !event.altKey && !event.shiftKey && !event.repeat && !event.defaultPrevented;
}

export interface SettingsShortcutOptions {
  enabled: boolean;
  open: boolean;
  onOpen: () => void;
  mac?: boolean;
}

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
