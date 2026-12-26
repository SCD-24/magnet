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
} from './comboboxModel';

interface KeyContext {
  nav: Nav;
  items: Item[];
  select: (item: Item) => void;
  open: () => void;
  search: (query: string) => void;
  setNav: (nav: Nav) => void;
}

function moveKey(event: KeyboardEvent<HTMLInputElement>, c: KeyContext): void {
  const { nav, items } = c;
  if (!nav.open && event.key === 'ArrowDown') {
    event.preventDefault();
    return c.open();
  }
  const next = nav.open ? nextActive(event.key, nav.active, items) : null;
  if (next === null) return;
  event.preventDefault();
  c.setNav({ ...nav, active: next });
}

function handleKey(event: KeyboardEvent<HTMLInputElement>, c: KeyContext): void {
  const { nav, items } = c;
  if (event.key === 'Escape' && nav.open) {
    event.preventDefault();
    event.stopPropagation();
    return c.setNav(CLOSED);
  }
  if (event.key === 'Enter' && nav.open) {
    const item = items[nav.active];
    event.preventDefault();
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
  if (source.known === false) return NO_ACTIVE;
  const items = source.view(query);
  if (query.trim() === '') return items.findIndex((item) => item.value === '');
  return Math.max(
    items.findIndex((item) => item.value !== ''),
    0,
  );
}

export function useCombobox(props: ComboboxProps) {
  const { source, value, onChange } = props;
  const [nav, setNav] = useState<Nav>(CLOSED);
  const items = useMemo(() => source.view(nav.query ?? ''), [source, nav.query]);
  const select = (item: Item): void => {
    if (item.disabled) return;
    onChange(item.value);
    setNav(CLOSED);
  };
  const open = (): void => {
    if (!nav.open) setNav(openNav(source, value));
  };
  const search = (query: string): void =>
    setNav({ open: true, query, active: firstMatch(source, query) });
  const handlers = makeHandlers({ nav, items, select, open, search, setNav });
  return { nav, items, select, handlers };
}

export type ComboboxState = ReturnType<typeof useCombobox>;
