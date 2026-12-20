import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react';
import { trapTab } from '../a11y/focusTrap';

export interface QuickSwitcherKeysInput {
  panelRef: RefObject<HTMLElement | null>;
  count: number;
  active: number;
  setActive: (index: number) => void;
  query: string;
  changeQuery: (query: string) => void;
  onChoose: (index: number) => void;
  onClose: () => void;
}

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
