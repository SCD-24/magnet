import { useEffect, useRef } from 'react';

/** How long a deep-linked row stays highlighted, in milliseconds. */
export const HIGHLIGHT_MS = 2000;

/**
 * On mount, scrolls the row with the given id into view and highlights it briefly.
 * @param row - id of the row element to reveal; nothing happens when absent or not found.
 */
export function useRowHighlight(row?: string): void {
  const initial = useRef(row);
  useEffect(() => {
    const element = initial.current ? document.getElementById(initial.current) : null;
    if (!element) return;
    element.scrollIntoView?.({ block: 'center' });
    element.setAttribute('data-highlighted', '');
    const timer = setTimeout(() => element.removeAttribute('data-highlighted'), HIGHLIGHT_MS);
    return () => {
      clearTimeout(timer);
      element.removeAttribute('data-highlighted');
    };
  }, []);
}
