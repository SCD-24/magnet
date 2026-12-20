import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

export const COPY_FEEDBACK_MS = 2000;

export const COPIED_TEXT = 'Copied';
export const COPY_FAILED_TEXT = "Couldn't copy";

export type Announce = (message: string) => void;

export const CopyAnnounceContext = createContext<Announce>(() => undefined);

export function useAnnounceCopy(): Announce {
  return useContext(CopyAnnounceContext);
}

export type CopyState = 'idle' | 'copied' | 'failed';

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

export interface UseCopy {
  state: CopyState;
  copy: (text: string, onFail?: () => void) => Promise<void>;
}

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
