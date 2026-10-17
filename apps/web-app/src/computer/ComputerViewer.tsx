import { useEffect, useRef, type RefObject } from 'react';
import { trapTab } from '../a11y/focusTrap';
import { LiveView } from './LiveView';

/** Props of ComputerViewer. */
export interface ComputerViewerProps {
  host: HTMLElement;
  onClose: () => void;
}

/** Moves focus to Close on open and back to the opener on close; Escape closes, Tab stays inside. */
function useViewerKeys(
  dialog: RefObject<HTMLElement>,
  close: RefObject<HTMLElement>,
  onClose: () => void,
): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    close.current?.focus();
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        closeRef.current();
      } else if (event.key === 'Tab') {
        trapTab(event, dialog.current);
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      opener?.focus?.();
    };
  }, [dialog, close]);
}

/**
 * Expanded, view-only dialog over the live desktop. Escape or Close returns to the panel; Tab stays
 * inside; focus moves in on open and back to the opener on close.
 * @param props - the shared host element and the close callback.
 * @returns the dialog.
 */
export function ComputerViewer({ host, onClose }: ComputerViewerProps) {
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useViewerKeys(dialog, close, onClose);
  return (
    <div className="computer-viewer-backdrop">
      <div
        className="computer-viewer"
        role="dialog"
        aria-modal="true"
        aria-label="Computer view"
        ref={dialog}
      >
        <div className="computer-viewer-head">
          <span className="computer-viewer-title">Computer · view only</span>
          <button type="button" className="button button-sm" ref={close} onClick={onClose}>
            Close
          </button>
        </div>
        <LiveView host={host} label="Expanded live view of the computer" />
      </div>
    </div>
  );
}
