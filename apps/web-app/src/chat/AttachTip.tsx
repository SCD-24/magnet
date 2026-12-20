import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';

export const ATTACH_TIP = 'Attach files. Agents can read them.';
export const ATTACH_TIP_DELAY_MS = 500;

function keyboardFocus(element: HTMLElement): boolean {
  try {
    return element.matches(':focus-visible');
  } catch {
    return false;
  }
}

function useEscapeHides(shown: boolean, hide: () => void): void {
  useEffect(() => {
    if (!shown) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      hide();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [shown, hide]);
}

function useDelay() {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancel = useCallback((): void => {
    clearTimeout(timer.current);
    timer.current = undefined;
  }, []);
  useEffect(() => cancel, [cancel]);
  const start = (run: () => void): void => {
    cancel();
    timer.current = setTimeout(run, ATTACH_TIP_DELAY_MS);
  };
  return { start, cancel };
}

function useAttachTip(blocked: boolean) {
  const [open, setOpen] = useState(false);
  const delay = useDelay();
  const hide = (): void => {
    delay.cancel();
    setOpen(false);
  };
  useEscapeHides(open && !blocked, hide);
  const handlers = {
    onPointerEnter: (event: PointerEvent): void => {
      if (event.pointerType !== 'touch') delay.start(() => setOpen(true));
    },
    onPointerLeave: hide,
    onFocus: (event: FocusEvent<HTMLElement>): void => {
      if (keyboardFocus(event.target)) setOpen(true);
    },
    onBlur: hide,
    onClick: hide,
  };
  return { shown: open && !blocked, handlers };
}

export function AttachTip({ blocked, children }: { blocked: boolean; children: ReactNode }) {
  const tip = useAttachTip(blocked);
  return (
    <span className="composer-attach-wrap" {...tip.handlers}>
      {children}
      {tip.shown && (
        <span className="composer-attach-tip" aria-hidden="true">
          <span className="composer-attach-tip-text">{ATTACH_TIP}</span>
        </span>
      )}
    </span>
  );
}
