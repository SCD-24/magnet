import type { ReactNode } from 'react';

export interface Item {
  value: string;
  label: string;
  detail?: string;
  disabled?: boolean;
}

export interface ComboSource {
  view: (query: string) => Item[];
  labelOf: (value: string) => string;
  known?: boolean;
}

export interface ComboboxProps {
  id: string;
  label: string;
  source: ComboSource;
  value: string;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  placeholder?: string;
  noMatch?: string;
  note?: ReactNode;
  onChange: (value: string) => void;
}

export interface Nav {
  open: boolean;
  query: string | null;
  active: number;
}

export const NO_ACTIVE = -1;

export const CLOSED: Nav = { open: false, query: null, active: NO_ACTIVE };

export function openNav(source: ComboSource, value: string): Nav {
  const active = source.view('').findIndex((i) => i.value === value && !i.disabled);
  return { open: true, query: null, active };
}

export function nextActive(key: string, active: number, items: Item[]): number | null {
  const last = items.reduce((at, item, i) => (item.disabled ? at : i), NO_ACTIVE);
  if (last === NO_ACTIVE) return null;
  const moves: Record<string, number> = {
    ArrowDown: Math.min(active + 1, last),
    ArrowUp: active === NO_ACTIVE ? last : Math.max(active - 1, 0),
    Home: 0,
    End: last,
  };
  return key in moves ? moves[key] : null;
}

export function optionId(id: string, items: Item[], item: Item): string {
  return `${id}-option-${items.indexOf(item)}`;
}
