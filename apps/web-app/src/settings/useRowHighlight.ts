import { useEffect, useRef } from 'react';

/** How long a deep-linked row stays highlighted, in milliseconds. */
export const HIGHLIGHT_MS = 2000;

/** Centers the element in the viewport. */
function center(element: HTMLElement): void {
  element.scrollIntoView?.({ block: 'center' });
}

/**
 * Scrolls the element into view and highlights it; returns the undo. Content above the row that
 * finishes loading shifts it away, so it is re-centered on each DOM change while highlighted.
 */
function reveal(element: HTMLElement): () => void {
  center(element);
  element.setAttribute('data-highlighted', '');
  const follow = new MutationObserver(() => center(element));
  follow.observe(document.body, { childList: true, subtree: true });
  const timer = setTimeout(() => stop(), HIGHLIGHT_MS);
  function stop(): void {
    clearTimeout(timer);
    follow.disconnect();
    element.removeAttribute('data-highlighted');
  }
  return stop;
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
