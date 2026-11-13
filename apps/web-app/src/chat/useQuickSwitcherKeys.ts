import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react';
import { trapTab } from '../a11y/focusTrap';

/** Inputs of {@link useQuickSwitcherKeys}. */
export interface QuickSwitcherKeysInput {
  panelRef: RefObject<HTMLElement | null>;
  /** Number of options, including the New agent row. */
  count: number;
  active: number;
  setActive: (index: number) => void;
  query: string;
  changeQuery: (query: string) => void;
  onChoose: (index: number) => void;
  onClose: () => void;
}

/** Index a navigation key moves to, or null for other keys. */
function target(key: string, active: number, count: number): number | null {
  if (key === 'ArrowDown') return (active + 1) % count;
  if (key === 'ArrowUp') return (active - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

function onEscape(event: ReactKeyboardEvent, input: QuickSwitcherKeysInput): void {
  event.preventDefault();
  event.stopPropagation();
  if (input.query !== '') input.changeQuery('');
  else input.onClose();
}

/**
 * Keyboard handling of the dialog: arrows (wrapping), Home/End, Enter, Escape and the Tab trap.
 * Focus stays in the input; only the active index moves.
 * @param input - the state and callbacks.
 * @returns a keydown handler for the dialog.
 */
export function useQuickSwitcherKeys(input: QuickSwitcherKeysInput) {
  return (event: ReactKeyboardEvent): void => {
    if (event.key === 'Tab') return trapTab(event.nativeEvent, input.panelRef.current);
    if (event.key === 'Escape') return onEscape(event, input);
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      return input.onChoose(input.active);
    }
    const next = target(event.key, input.active, input.count);
    if (next === null) return;
    event.preventDefault();
    input.setActive(next);
  };
}
