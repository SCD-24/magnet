import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { HistoryStatus } from './historySession';
import type { PreviousPages } from './useThreadHistory';

const LABELS: Record<HistoryStatus, string> = {
  idle: 'Load previous messages',
  loading: 'Loading previous messages…',
  error: 'Retry',
};

/** When the button goes while focused, focus moves to the chat history around it. */
function useFocusHandOff(): RefObject<HTMLButtonElement | null> {
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const node = button.current;
    return () => {
      if (!node || document.activeElement !== node) return;
      node.closest<HTMLElement>('.thread')?.focus({ preventScroll: true });
    };
  }, []);
  return button;
}

/**
 * The control above the oldest shown message that loads the previous page. One button for every
 * state, so keyboard focus survives loading and a failure.
 * @param props - the thread's older history.
 * @param props.previous - its load status and the load, which is also its Retry.
 * @returns the button, with the error above it after a failed load.
 */
export function PreviousPagesControl({ previous }: { previous: PreviousPages }) {
  const { status, load } = previous;
  const button = useFocusHandOff();
  const busy = status === 'loading' || undefined;
  return (
    <div className="thread-previous">
      {status === 'error' && (
        <p className="thread-previous-error" role="alert">
          Could not load previous messages.
        </p>
      )}
      {/* aria-disabled, not disabled: a disabled button would drop keyboard focus. */}
      <button
        type="button"
        className="button button-sm"
        ref={button}
        aria-busy={busy}
        aria-disabled={busy}
        onClick={load}
      >
        {LABELS[status]}
      </button>
    </div>
  );
}
