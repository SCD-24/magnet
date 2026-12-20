import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { HistoryStatus } from './historySession';
import type { PreviousPages } from './useThreadHistory';

const LABELS: Record<HistoryStatus, string> = {
  idle: 'Load previous messages',
  loading: 'Loading previous messages…',
  error: 'Retry',
};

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
