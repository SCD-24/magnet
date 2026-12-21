import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';
import { trapTab } from '../a11y/focusTrap';
import { EmptyViewHint, LiveView } from './LiveView';
import { focusHandBack } from './useComputerSession';

export interface ComputerViewerProps {
  host: HTMLElement;
  onClose: () => void;
  handle?: string;
  driving?: boolean;
  banner?: ReactNode;
}

interface Keys {
  dialog: RefObject<HTMLElement | null>;
  close: RefObject<HTMLElement | null>;
  onClose: () => void;
  driving: boolean;
  keepsEscape: () => boolean;
}

function keeps(driving: boolean, host: HTMLElement): boolean {
  return driving && host.contains(document.activeElement);
}

function keyHandler(keys: RefObject<Keys>) {
  return (event: KeyboardEvent): void => {
    const current = keys.current;
    if (!current) return;
    if (event.key === 'Escape') {
      if (current.keepsEscape()) return;
      event.stopPropagation();
      current.onClose();
    } else if (event.key === 'Tab') {
      trapTab(event, current.dialog.current);
    }
  };
}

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
  hintId: string;
}

function ExpandedFrame({ host, handle, driving, hintId }: FrameProps) {
  return (
    <LiveView
      host={host}
      label="Expanded live view of the computer"
      handle={handle ?? 'The agent'}
      {...(handle ? { owner: handle } : {})}
      interactive={driving}
      {...(driving ? {} : { describedBy: hintId })}
    />
  );
}

export function ComputerViewer(props: ComputerViewerProps) {
  const { host, onClose, handle, driving = false, banner } = props;
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const hintId = useId();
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
        <ExpandedFrame host={host} handle={handle} driving={driving} hintId={hintId} />
        {!driving && <EmptyViewHint owner={handle} id={hintId} />}
      </div>
    </div>
  );
}
