import { useEffect, useRef } from 'react';
import { isMacPlatform } from '../account/useSettingsShortcut';

const SHORTCUT_KEY = 'n';

/**
 * Reports whether a keydown is the New agent shortcut: Cmd+N on mac, Ctrl+N elsewhere.
 * @param event - the keyboard event.
 * @param mac - whether the platform modifier is Cmd.
 * @returns true when the event is exactly the platform modifier plus N.
 */
export function isNewAgentShortcut(event: KeyboardEvent, mac: boolean): boolean {
  if (event.key.toLowerCase() !== SHORTCUT_KEY) return false;
  const modifier = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return modifier && !event.altKey && !event.shiftKey && !event.repeat && !event.defaultPrevented;
}

/** Options of {@link useNewAgentShortcut}. */
export interface NewAgentShortcutOptions {
  /** Whether the shortcut is active (signed in and not gated). */
  enabled: boolean;
  /** Whether a modal is open already; the shortcut does nothing then. */
  blocked: boolean;
  /** Opens the New agent modal. */
  onOpen: () => void;
  /** Platform override; defaults to {@link isMacPlatform}. */
  mac?: boolean;
}

/**
 * Opens the New agent modal on Cmd/Ctrl+N, including from the composer, unless a modal is open.
 * @param options - enabled/blocked flags, the open handler and an optional platform override.
 */
export function useNewAgentShortcut({
  enabled,
  blocked,
  onOpen,
  mac = isMacPlatform(),
}: NewAgentShortcutOptions): void {
  const blockedRef = useRef(blocked);
  const onOpenRef = useRef(onOpen);
  blockedRef.current = blocked;
  onOpenRef.current = onOpen;
  useEffect(() => {
    if (!enabled) return undefined;
    const handler = (event: KeyboardEvent): void => {
      if (!isNewAgentShortcut(event, mac)) return;
      event.preventDefault();
      if (!blockedRef.current) onOpenRef.current();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [enabled, mac]);
}
