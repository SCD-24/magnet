import { useMemo, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import {
  buildView,
  CLOSED,
  nextActive,
  openNav,
  type Item,
  type ModelComboboxProps,
  type Nav,
  type View,
} from './comboboxModel';

interface KeyContext {
  nav: Nav;
  view: View;
  select: (item: Item) => void;
  open: () => void;
  setNav: (nav: Nav) => void;
}

function moveKey(event: KeyboardEvent<HTMLInputElement>, c: KeyContext): void {
  const { nav, view } = c;
  if (!nav.open && event.key === 'ArrowDown') {
    event.preventDefault();
    return c.open();
  }
  const next = nav.open ? nextActive(event.key, nav.active, view.flat.length) : null;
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
  if (event.key === 'Enter' && nav.open && view.flat[nav.active]) {
    event.preventDefault();
    return c.select(view.flat[nav.active]);
  }
  moveKey(event, c);
}

function makeHandlers(c: KeyContext) {
  return {
    onFocus: c.open,
    onClick: c.open,
    onBlur: () => c.setNav(CLOSED),
    onChange: (event: ChangeEvent<HTMLInputElement>) =>
      c.setNav({ open: true, query: event.target.value, active: 0 }),
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => handleKey(event, c),
  };
}

/** Combobox state: open/query/active row, the filtered view and the input's event handlers. */
export function useCombobox(props: ModelComboboxProps) {
  const { models, savedValue, value, onChange } = props;
  const [nav, setNav] = useState<Nav>(CLOSED);
  const view = useMemo(
    () => buildView(models, savedValue, nav.query ?? ''),
    [models, savedValue, nav.query],
  );
  const select = (item: Item): void => {
    onChange(item.value);
    setNav(CLOSED);
  };
  const open = (): void => {
    if (!nav.open) setNav(openNav(models, savedValue, value));
  };
  const handlers = makeHandlers({ nav, view, select, open, setNav });
  return { nav, view, select, handlers };
}

/** What useCombobox returns. */
export type Combobox = ReturnType<typeof useCombobox>;
