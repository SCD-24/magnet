import { useEffect, useRef } from 'react';
import { isMacPlatform } from '../account/useSettingsShortcut';

const SHORTCUT_KEY = 'n';

export function isNewAgentShortcut(event: KeyboardEvent, mac: boolean): boolean {
  if (event.key.toLowerCase() !== SHORTCUT_KEY) return false;
  const modifier = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return modifier && !event.altKey && !event.shiftKey && !event.repeat && !event.defaultPrevented;
}

export interface NewAgentShortcutOptions {
  enabled: boolean;
  blocked: boolean;
  onOpen: () => void;
  mac?: boolean;
}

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
