// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/dom/reduced.ts at e10afe49.

import { requestFrame } from './frameClock';

const QUERY = '(prefers-reduced-motion: reduce)';

export type ReducedMotionListener = (reduced: boolean) => void;

const listeners = new Set<ReducedMotionListener>();
let list: MediaQueryList | null | undefined;

function onChange(event: MediaQueryListEvent): void {
  for (const listener of listeners) listener(event.matches);
  requestFrame();
}

function media(): MediaQueryList | null {
  if (list === undefined) {
    list = window.matchMedia?.(QUERY) ?? null;
    list?.addEventListener('change', onChange);
  }
  return list;
}

export function prefersReducedMotion(): boolean {
  return media()?.matches ?? false;
}

export function subscribeReducedMotion(listener: ReducedMotionListener): () => void {
  media();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
