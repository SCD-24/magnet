import { useEffect, useRef } from 'react';

/** How long a deep-linked row stays highlighted, in milliseconds. */
export const HIGHLIGHT_MS = 2000;

/** Scrolls the element into view and highlights it; returns the undo. */
function reveal(element: HTMLElement): () => void {
  element.scrollIntoView?.({ block: 'center' });
  element.setAttribute('data-highlighted', '');
  const timer = setTimeout(() => element.removeAttribute('data-highlighted'), HIGHLIGHT_MS);
  return () => {
    clearTimeout(timer);
    element.removeAttribute('data-highlighted');
  };
}

/**
 * On mount, scrolls the row with the given id into view and highlights it briefly. A row that
 * renders after its data loads (e.g. web search) is revealed as soon as it appears.
 * @param row - id of the row element to reveal; nothing happens when absent.
 */
export function useRowHighlight(row?: string): void {
  const initial = useRef(row);
  useEffect(() => {
    const id = initial.current;
    if (!id) return;
    let undo: (() => void) | undefined;
    const found = document.getElementById(id);
    if (found) return reveal(found);
    const observer = new MutationObserver(() => {
      const element = document.getElementById(id);
      if (!element) return;
      observer.disconnect();
      undo = reveal(element);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      undo?.();
    };
  }, []);
}
