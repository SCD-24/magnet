import { useEffect, useRef, type MouseEvent } from 'react';
import { NO_ACTIVE, type Nav } from './comboboxModel';

interface DropdownInput {
  enabled: boolean;
  nav: Nav;
  listId: string;
  activeId?: string;
  value: string;
}

function reveal(option: HTMLElement | null): void {
  const list = option?.closest('[role="listbox"]');
  if (!option || !list) return;
  const row = option.getBoundingClientRect();
  const top = list.getBoundingClientRect().top + list.clientTop;
  const bottom = top + list.clientHeight;
  if (row.top < top) list.scrollTop -= Math.ceil(top - row.top);
  else if (row.bottom > bottom) list.scrollTop += Math.ceil(row.bottom - bottom);
  list.scrollIntoView?.({ block: 'nearest' });
}

function revealTop(list: HTMLElement | null): void {
  if (!list) return;
  list.scrollTop = 0;
  list.scrollIntoView?.({ block: 'nearest' });
}

export function useDropdownInput({ enabled, nav, listId, activeId, value }: DropdownInput) {
  const ref = useRef<HTMLInputElement>(null);
  const { open, query } = nav;
  const unset = enabled && open && nav.active === NO_ACTIVE;
  const replaceable = enabled && query === null;
  useEffect(() => {
    const input = ref.current;
    if (replaceable && input && document.activeElement === input) input.select();
  }, [replaceable, open, value]);
  useEffect(() => {
    if (enabled && activeId) reveal(document.getElementById(activeId));
  }, [enabled, activeId, query]);
  useEffect(() => {
    if (unset) revealTop(document.getElementById(listId));
  }, [unset, listId]);
  const onMouseDown = (event: MouseEvent<HTMLInputElement>): void => {
    if (!replaceable || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.select();
  };
  return { ref, onMouseDown };
}
