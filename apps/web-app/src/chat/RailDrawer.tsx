import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { trapTab } from '../a11y/focusTrap';
import { RAIL_DRAWER_ID } from './useRailDrawer';

/** Props of RailDrawer. */
export interface RailDrawerProps {
  /** Accessible name of the dialog. */
  label: string;
  onClose: () => void;
  /** The agent rail. */
  children: ReactNode;
}

const SELECTED_ROW = '[data-agent-id][aria-current="true"]';
const OTHER_MODAL = `[aria-modal='true']:not(#${RAIL_DRAWER_ID})`;
const OPEN_MENU = "[role='menu']";

function useDrawerKeys(drawer: RefObject<HTMLElement | null>, onClose: () => void): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Tab') {
        trapTab(event, drawer.current);
      } else if (event.key === 'Escape') {
        // A menu or the settings dialog on top takes the key first.
        if (event.defaultPrevented || document.querySelector(`${OTHER_MODAL}, ${OPEN_MENU}`))
          return;
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [drawer, onClose]);
}

/** Moves focus to the selected agent on mount, else the first control. */
function useInitialFocus(drawer: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const target =
      drawer.current?.querySelector<HTMLElement>(SELECTED_ROW) ??
      drawer.current?.querySelector<HTMLElement>('button');
    target?.focus();
  }, [drawer]);
}

/**
 * Left drawer holding the agent rail under 640px: a modal dialog with a scrim, a Tab trap and
 * Escape or scrim press to close. Focus starts on the selected agent.
 * @param props - dialog name, close callback and the rail.
 * @returns the drawer.
 */
export function RailDrawer({ label, onClose, children }: RailDrawerProps) {
  const drawer = useRef<HTMLDivElement>(null);
  useDrawerKeys(drawer, onClose);
  useInitialFocus(drawer);
  return (
    <div className="rail-drawer-root">
      <div className="rail-drawer-scrim" aria-hidden="true" onClick={onClose} />
      <div
        id={RAIL_DRAWER_ID}
        ref={drawer}
        className="rail-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={label}
      >
        {children}
      </div>
    </div>
  );
}
