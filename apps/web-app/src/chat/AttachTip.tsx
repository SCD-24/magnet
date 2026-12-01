import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';

/** Text of the attach button's tooltip. */
export const ATTACH_TIP = 'Attach files. Agents can read them.';
/** How long the pointer rests on the button before the tooltip shows. */
export const ATTACH_TIP_DELAY_MS = 500;

/** Whether focus came from the keyboard; a click on the button does not show the tooltip. */
function keyboardFocus(element: HTMLElement): boolean {
  try {
    return element.matches(':focus-visible');
  } catch {
    return false;
  }
}

/**
 * Takes Escape before any other handler while the tooltip is shown (same pattern as the paste
 * viewer), so it hides the tooltip and does not also close the agent panel or clear the draft.
 */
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

/** A timer that can be cancelled, and is on unmount. */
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

/**
 * Show state of the tooltip: after a pause on hover, at once on keyboard focus, never on touch.
 * A click on the button hides it (and cancels a pending show), as the click is the answer to it.
 */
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

/**
 * Wraps the attach button with its tooltip. The tooltip is inside the wrapper, so hovering it keeps
 * it open. It is hidden from screen readers: the button's description (the limits line) says the
 * same.
 * @param props - the button, and whether files are refused now (no tooltip then).
 * @returns the wrapper.
 */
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
