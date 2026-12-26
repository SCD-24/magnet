import { useEffect, useRef, type MouseEvent } from 'react';
import type { Nav } from './comboboxModel';

interface DropdownInput {
  enabled: boolean;
  nav: Nav;
  activeId?: string;
  value: string;
}

function reveal(option: HTMLElement | null): void {
  const list = option?.closest('[role="listbox"]');
  if (!option || !list) return;
  const row = option.getBoundingClientRect();
  // The border covers the edge of the box, and scrollTop drops half pixels: round outwards.
  const top = list.getBoundingClientRect().top + list.clientTop;
  const bottom = top + list.clientHeight;
  if (row.top < top) list.scrollTop -= Math.ceil(top - row.top);
  else if (row.bottom > bottom) list.scrollTop += Math.ceil(row.bottom - bottom);
  list.scrollIntoView?.({ block: 'nearest' });
}

export function useDropdownInput({ enabled, nav, activeId, value }: DropdownInput) {
  const ref = useRef<HTMLInputElement>(null);
  const { open, query } = nav;
  const replaceable = enabled && query === null;
  useEffect(() => {
    const input = ref.current;
    if (replaceable && input && document.activeElement === input) input.select();
  }, [replaceable, open, value]);
  useEffect(() => {
    if (enabled && activeId) reveal(document.getElementById(activeId));
  }, [enabled, activeId, query]);
  const onMouseDown = (event: MouseEvent<HTMLInputElement>): void => {
    if (!replaceable || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.select();
  };
  return { ref, onMouseDown };
}
