import { useCallback, useEffect, useRef, useState } from 'react';

export const RAIL_DRAWER_ID = 'rail-drawer';

export interface RailDrawer {
  open: boolean;
  show: (opener?: HTMLElement | null) => void;
  close: () => void;
  release: () => HTMLElement | null;
}

export function useRailDrawer(enabled: boolean): RailDrawer {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!enabled) setOpen(false);
  }, [enabled]);
  const show = useCallback((from?: HTMLElement | null) => {
    opener.current = from ?? (document.activeElement as HTMLElement | null);
    setOpen(true);
  }, []);
  const close = useCallback(() => {
    setOpen(false);
    if (opener.current?.isConnected) opener.current.focus();
    opener.current = null;
  }, []);
  const release = useCallback(() => {
    const from = opener.current;
    opener.current = null;
    setOpen(false);
    return from;
  }, []);
  return { open: enabled && open, show, close, release };
}
