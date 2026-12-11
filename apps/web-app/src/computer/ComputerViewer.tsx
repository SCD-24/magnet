import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { trapTab } from '../a11y/focusTrap';
import { LiveView } from './LiveView';
import { focusHandBack } from './useComputerSession';

/** Props of ComputerViewer. */
export interface ComputerViewerProps {
  host: HTMLElement;
  onClose: () => void;
  /** The agent's handle with its leading @; without it the title and names use the plain wording. */
  handle?: string;
  /** True while this window drives: Escape then belongs to the remote desktop. */
  driving?: boolean;
  /** The control banner, shown directly under the header. */
  banner?: ReactNode;
}

interface Keys {
  dialog: RefObject<HTMLElement | null>;
  close: RefObject<HTMLElement | null>;
  onClose: () => void;
  driving: boolean;
  keepsEscape: () => boolean;
}

/** True while this window drives and the remote keyboard has focus. */
function keeps(driving: boolean, host: HTMLElement): boolean {
  return driving && host.contains(document.activeElement);
}

/** Escape closes unless the remote keyboard has it; Tab stays inside the dialog. */
function keyHandler(keys: RefObject<Keys>) {
  return (event: KeyboardEvent): void => {
    const current = keys.current;
    if (!current) return;
    if (event.key === 'Escape') {
      // While the remote keyboard has focus, Escape is the remote desktop's key.
      if (current.keepsEscape()) return;
      event.stopPropagation();
      current.onClose();
    } else if (event.key === 'Tab') {
      trapTab(event, current.dialog.current);
    }
  };
}

/**
 * Moves focus to Close on open and back to the opener on close; Escape closes, Tab stays inside.
 * An opener that left with the open (Take over) hands focus to Hand back while the user drives.
 */
function useViewerKeys(keys: Keys): void {
  const latest = useRef(keys);
  latest.current = keys;
  const { close } = keys;
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    close.current?.focus();
    const onKeyDown = keyHandler(latest);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      if (opener?.isConnected && opener !== document.body) opener.focus();
      else if (latest.current.driving) focusHandBack();
    };
  }, [close]);
}

/**
 * Whose computer it is and who drives it, e.g. "@glenn-research's computer · view only".
 * @param driving - true while this window drives.
 * @param handle - the agent's handle with its leading @, when known.
 * @returns the caption text.
 */
export function computerCaption(driving: boolean, handle: string | undefined): string {
  const state = driving ? "You're in control" : 'view only';
  return handle ? `${handle}'s computer · ${state}` : `Computer · ${state}`;
}

interface HeadProps {
  title: string;
  close: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}

function ViewerHead({ title, close, onClose }: HeadProps) {
  return (
    <div className="computer-viewer-head">
      <span className="computer-viewer-title">{title}</span>
      <button type="button" className="button button-sm" ref={close} onClick={onClose}>
        Close
      </button>
    </div>
  );
}

interface FrameProps {
  host: HTMLElement;
  handle: string | undefined;
  driving: boolean;
}

function ExpandedFrame({ host, handle, driving }: FrameProps) {
  return (
    <LiveView
      host={host}
      label="Expanded live view of the computer"
      handle={handle ?? 'The agent'}
      {...(handle ? { owner: handle } : {})}
      interactive={driving}
    />
  );
}

/**
 * Expanded dialog over the live desktop. Escape or Close returns to the panel; Tab stays inside;
 * focus moves in on open and back to the opener on close. While the user drives, Escape goes to the
 * remote desktop until Shift+F12 moves focus out of it.
 * @param props - the shared host element, the close callback, the handle, the driving flag and the banner.
 * @returns the dialog.
 */
export function ComputerViewer(props: ComputerViewerProps) {
  const { host, onClose, handle, driving = false, banner } = props;
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useViewerKeys({ dialog, close, onClose, driving, keepsEscape: () => keeps(driving, host) });
  return (
    <div className="computer-viewer-backdrop">
      <div
        className="computer-viewer"
        role="dialog"
        aria-modal="true"
        aria-label="Computer view"
        ref={dialog}
      >
        <ViewerHead title={computerCaption(driving, handle)} close={close} onClose={onClose} />
        {banner}
        <ExpandedFrame host={host} handle={handle} driving={driving} />
      </div>
    </div>
  );
}
