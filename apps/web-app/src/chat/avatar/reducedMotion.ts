// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/dom/reduced.ts at e10afe49.

/** The system's prefers-reduced-motion setting, watched once for the whole page. */
import { requestFrame } from './frameClock';

const QUERY = '(prefers-reduced-motion: reduce)';

/** Told the new setting each time it changes. */
export type ReducedMotionListener = (reduced: boolean) => void;

const listeners = new Set<ReducedMotionListener>();
let list: MediaQueryList | null | undefined;

function onChange(event: MediaQueryListEvent): void {
  for (const listener of listeners) listener(event.matches);
  // Parked avatars pick up the change on their next frame, so give them one.
  requestFrame();
}

function media(): MediaQueryList | null {
  if (list === undefined) {
    list = window.matchMedia?.(QUERY) ?? null;
    list?.addEventListener('change', onChange);
  }
  return list;
}

/**
 * The current setting.
 * @returns true while the system asks for reduced motion; false where matchMedia is missing.
 */
export function prefersReducedMotion(): boolean {
  return media()?.matches ?? false;
}

/**
 * Follows the setting; it is not called with the current value.
 * @param listener - called on each change.
 * @returns the unsubscribe function.
 */
export function subscribeReducedMotion(listener: ReducedMotionListener): () => void {
  media();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
