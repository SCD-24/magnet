import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { trapTab } from '../a11y/focusTrap';

const TITLE_ID = 'settings-modal-title';

/** Props of SettingsModal. */
export interface SettingsModalProps {
  onClose: () => void;
  children: ReactNode;
  labelledBy?: string;
  /** Visible header title. Omit when the content renders its own heading (see labelledBy). */
  title?: string;
  /** Accessible name of the close button. Defaults to 'Close settings'. */
  closeLabel?: string;
  /** Extra class on the dialog panel, for modal-specific layout. */
  className?: string;
  /** CSS selector of the control inside the panel that takes initial focus; defaults to Close. */
  initialFocus?: string;
}

function useModalEvents(
  onClose: () => void,
  scrim: RefObject<HTMLDivElement | null>,
  panel: RefObject<HTMLDivElement | null>,
) {
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.defaultPrevented) onClose();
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

function useFocusRestore(
  target: RefObject<HTMLElement | null>,
  panel: RefObject<HTMLElement | null>,
  initialFocus?: string,
) {
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const preferred = initialFocus ? panel.current?.querySelector<HTMLElement>(initialFocus) : null;
    (preferred ?? target.current)?.focus();
    return () => {
      // The saved element can unmount while open (the account menu moves between layouts).
      const next = previous?.isConnected
        ? previous
        : document.querySelector<HTMLElement>('[data-account-menu-trigger]');
      next?.focus();
    };
    // Initial focus is chosen once, on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
  buttonRef: RefObject<HTMLButtonElement | null>;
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

/**
 * Visible header title; renders nothing when the content brings its own heading.
 * @param props - the optional title text.
 * @returns the heading or nothing.
 */
function ModalTitle({ title }: { title?: string }) {
  if (!title) return null;
  return (
    <h2 id={TITLE_ID} className="modal-title">
      {title}
    </h2>
  );
}

function useModal(onClose: () => void, initialFocus?: string) {
  const scrim = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useFocusRestore(closeButton, panel, initialFocus);
  useModalEvents(onClose, scrim, panel);
  return { scrim, panel, closeButton };
}

/**
 * Modal dialog around the settings content with focus trap and restore.
 * @param props - close callback, content, optional title, label id, close-button label, panel
 *   class and initial-focus selector.
 * @returns the modal.
 */
export function SettingsModal(props: SettingsModalProps) {
  const { onClose, children, title, closeLabel = 'Close settings', className } = props;
  const { scrim, panel, closeButton } = useModal(onClose, props.initialFocus);
  const labelledBy = props.labelledBy ?? (title ? TITLE_ID : undefined);
  return (
    <div ref={scrim} className="modal-scrim">
      <div
        ref={panel}
        className={className ? `modal ${className}` : 'modal'}
        role="dialog"
        aria-modal="true"
        aria-label={labelledBy ? undefined : 'Settings'}
        aria-labelledby={labelledBy}
      >
        <header className="modal-header">
          <ModalTitle title={title} />
          <CloseButton buttonRef={closeButton} onClose={onClose} label={closeLabel} />
        </header>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}
