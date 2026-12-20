import { useEffect, useRef } from 'react';

export const HIGHLIGHT_MS = 2000;

function center(element: HTMLElement): void {
  element.scrollIntoView?.({ block: 'center' });
}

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
