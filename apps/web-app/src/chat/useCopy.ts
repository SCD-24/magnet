import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

/** How long Copied / Couldn't copy stays on a button and in the live region. */
export const COPY_FEEDBACK_MS = 2000;

export const COPIED_TEXT = 'Copied';
export const COPY_FAILED_TEXT = "Couldn't copy";

/** Where a copy outcome is announced: the thread's one polite live region. */
export type Announce = (message: string) => void;

export const CopyAnnounceContext = createContext<Announce>(() => undefined);

/** The thread's announcer; a no-op outside a thread. */
export function useAnnounceCopy(): Announce {
  return useContext(CopyAnnounceContext);
}

export type CopyState = 'idle' | 'copied' | 'failed';

/** Selects every character inside an element, so Ctrl/Cmd+C works when the clipboard is blocked. */
export function selectContents(element: Element | null | undefined): void {
  const selection = typeof window.getSelection === 'function' ? window.getSelection() : null;
  if (!element || !selection) return;
  const range = document.createRange();
  range.selectNodeContents(element);
  selection.removeAllRanges();
  selection.addRange(range);
}

async function write(text: string): Promise<CopyState> {
  try {
    await navigator.clipboard.writeText(text);
    return 'copied';
  } catch {
    return 'failed';
  }
}

/** Result of useCopy. */
export interface UseCopy {
  state: CopyState;
  /** Copies text; on failure runs onFail (select-the-text fallback) and reports 'failed'. */
  copy: (text: string, onFail?: () => void) => Promise<void>;
}

/**
 * Clipboard copy with a 2s Copied / Couldn't copy state, announced politely.
 * @returns the state and the copy function.
 */
export function useCopy(): UseCopy {
  const announce = useAnnounceCopy();
  const [state, setState] = useState<CopyState>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = useCallback(
    async (text: string, onFail?: () => void) => {
      const next = await write(text);
      if (next === 'failed') onFail?.();
      setState(next);
      announce(next === 'copied' ? COPIED_TEXT : COPY_FAILED_TEXT);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        setState('idle');
        announce('');
      }, COPY_FEEDBACK_MS);
    },
    [announce],
  );

  return { state, copy };
}
