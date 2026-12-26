import { useMemo, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import {
  CLOSED,
  NO_ACTIVE,
  nextActive,
  openNav,
  type ComboboxProps,
  type ComboSource,
  type Item,
  type Nav,
  type View,
} from './comboboxModel';

interface KeyContext {
  nav: Nav;
  view: View;
  holdEnter: boolean;
  select: (item: Item) => void;
  open: () => void;
  search: (query: string) => void;
  setNav: (nav: Nav) => void;
}

function moveKey(event: KeyboardEvent<HTMLInputElement>, c: KeyContext): void {
  const { nav, view } = c;
  if (!nav.open && event.key === 'ArrowDown') {
    event.preventDefault();
    return c.open();
  }
  const next = nav.open ? nextActive(event.key, nav.active, view.flat) : null;
  if (next === null) return;
  event.preventDefault();
  c.setNav({ ...nav, active: next });
}

function handleKey(event: KeyboardEvent<HTMLInputElement>, c: KeyContext): void {
  const { nav, view } = c;
  if (event.key === 'Escape' && nav.open) {
    event.preventDefault();
    event.stopPropagation();
    return c.setNav(CLOSED);
  }
  if (event.key === 'Enter' && nav.open) {
    const item = view.flat[nav.active];
    if (item || c.holdEnter) event.preventDefault();
    if (item) c.select(item);
    return;
  }
  moveKey(event, c);
}

function makeHandlers(c: KeyContext) {
  return {
    onFocus: c.open,
    onClick: c.open,
    onBlur: () => c.setNav(CLOSED),
    onChange: (event: ChangeEvent<HTMLInputElement>) => c.search(event.target.value),
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => handleKey(event, c),
  };
}

function firstMatch(source: ComboSource, query: string): number {
  if (query.trim() === '') return 0;
  const at = source.view(query).flat.findIndex((item) => item.value !== '');
  return Math.max(at, 0);
}

export function useCombobox(props: ComboboxProps) {
  const { source, value, dropdown = false, onChange } = props;
  const [nav, setNav] = useState<Nav>(CLOSED);
  const view = useMemo(() => source.view(nav.query ?? ''), [source, nav.query]);
  const select = (item: Item): void => {
    if (item.disabled) return;
    onChange(item.value);
    setNav(CLOSED);
  };
  const open = (): void => {
    if (!nav.open) setNav(openNav(source, value, dropdown ? NO_ACTIVE : 0));
  };
  const search = (query: string): void =>
    setNav({ open: true, query, active: dropdown ? firstMatch(source, query) : 0 });
  const handlers = makeHandlers({ nav, view, holdEnter: dropdown, select, open, search, setNav });
  return { nav, view, select, handlers };
}

export type ComboboxState = ReturnType<typeof useCombobox>;
