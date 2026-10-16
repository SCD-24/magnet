import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { trapTab } from '../a11y/focusTrap';

/** Props of SettingsModal. */
export interface SettingsModalProps {
  onClose: () => void;
  children: ReactNode;
  labelledBy?: string;
  /** Accessible name of the close button. Defaults to 'Close settings'. */
  closeLabel?: string;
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
  label,
}: {
  buttonRef: RefObject<HTMLButtonElement>;
  onClose: () => void;
  label: string;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      className="modal-close"
      aria-label={label}
      onClick={onClose}
    >
      ×
    </button>
  );
}

function useModal(onClose: () => void) {
  const scrim = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useFocusRestore(closeButton);
  useModalEvents(onClose, scrim, panel);
  return { scrim, panel, closeButton };
}

/**
 * Modal dialog around the settings content with focus trap and restore.
 * @param props - close callback, content, optional label id and close-button label.
 * @returns the modal.
 */
export function SettingsModal(props: SettingsModalProps) {
  const { onClose, children, labelledBy, closeLabel = 'Close settings' } = props;
  const { scrim, panel, closeButton } = useModal(onClose);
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
        <CloseButton buttonRef={closeButton} onClose={onClose} label={closeLabel} />
        {children}
      </div>
    </div>
  );
}
