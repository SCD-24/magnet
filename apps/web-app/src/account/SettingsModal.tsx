import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { trapTab } from '../a11y/focusTrap';

/** Props of SettingsModal. */
export interface SettingsModalProps {
  onClose: () => void;
  children: ReactNode;
  labelledBy?: string;
}

function useModalEvents(
  onClose: () => void,
  scrim: RefObject<HTMLDivElement>,
  panel: RefObject<HTMLDivElement>,
) {
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
      if (event.key === 'Tab') trapTab(event, panel.current);
    };
    const onClick = (event: MouseEvent): void => {
      if (event.target === scrim.current) onClose();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('click', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('click', onClick);
    };
  }, [onClose, scrim, panel]);
}

function useFocusRestore(target: RefObject<HTMLElement>) {
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    target.current?.focus();
    return () => {
      // The saved element can unmount while open (the account menu moves between layouts).
      const next = previous?.isConnected
        ? previous
        : document.querySelector<HTMLElement>('[data-account-menu-trigger]');
      next?.focus();
    };
  }, [target]);
}

/**
 * Top-right button that dismisses the modal.
 * @param props - ref receiving initial focus and the close callback.
 * @returns the close button.
 */
function CloseButton({
  buttonRef,
  onClose,
}: {
  buttonRef: RefObject<HTMLButtonElement>;
  onClose: () => void;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      className="modal-close"
      aria-label="Close settings"
      onClick={onClose}
    >
      ×
    </button>
  );
}

/**
 * Modal dialog around the settings content with focus trap and restore.
 * @param props - close callback, content and optional label id.
 * @returns the modal.
 */
export function SettingsModal({ onClose, children, labelledBy }: SettingsModalProps) {
  const scrim = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useFocusRestore(closeButton);
  useModalEvents(onClose, scrim, panel);
  return (
    <div ref={scrim} className="modal-scrim">
      <div
        ref={panel}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={labelledBy ? undefined : 'Settings'}
        aria-labelledby={labelledBy}
      >
        <CloseButton buttonRef={closeButton} onClose={onClose} />
        {children}
      </div>
    </div>
  );
}
