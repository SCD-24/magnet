import { useCallback, useEffect, useRef, useState } from 'react';

/** Id shared by the drawer and the header button that opens it. */
export const RAIL_DRAWER_ID = 'rail-drawer';

/** State and controls of the mobile agent drawer. */
export interface RailDrawer {
  /** Whether the drawer is showing; always false when the layout has no drawer. */
  open: boolean;
  /** Opens the drawer; `opener` (the menu button) receives focus again on close. */
  show: (opener?: HTMLElement | null) => void;
  /** Closes the drawer and returns focus to the opener. */
  close: () => void;
  /**
   * Closes the drawer without moving focus and returns the opener, for flows that hand focus to
   * something else (the agent panel). Null when the drawer was not open.
   */
  release: () => HTMLElement | null;
}

/**
 * Open state of the mobile agent drawer with focus restore. The drawer closes by itself when the
 * layout stops having one (the viewport grew past the mobile breakpoint).
 * @param enabled - whether the current layout has a drawer.
 * @returns the open flag and controls.
 */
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
