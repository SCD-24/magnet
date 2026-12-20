import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { Entry } from './folders';
import { entryKey, rangeKeys, selectableKeys } from './selection';

export type CheckState = 'true' | 'false' | 'mixed';

interface Picked {
  folder: string;
  keys: ReadonlySet<string>;
  anchor?: string;
}

const OWN_KEYS =
  'input, textarea, select, [contenteditable="true"], [role="menu"], [role="dialog"]';

function liveKeys(picked: Picked, folder: string, order: readonly string[]): Set<string> {
  if (picked.folder !== folder) return new Set();
  return new Set(order.filter((key) => picked.keys.has(key)));
}

function checkState(selected: number, total: number): CheckState {
  if (selected === 0) return 'false';
  return selected === total ? 'true' : 'mixed';
}

function toggled(selected: Set<string>, range: readonly string[], key: string): Set<string> {
  const on = !selected.has(key);
  const next = new Set(selected);
  for (const each of range) {
    if (on) next.add(each);
    else next.delete(each);
  }
  return next;
}

export function useSelection(entries: readonly Entry[], folder: string) {
  const [picked, setPicked] = useState<Picked>({ folder, keys: new Set() });
  const order = useMemo(() => selectableKeys(entries), [entries]);
  const selected = useMemo(() => liveKeys(picked, folder, order), [picked, folder, order]);
  const toggle = (key: string, shift: boolean): void => {
    const anchor = shift && picked.anchor !== undefined ? picked.anchor : key;
    const range = shift ? rangeKeys(order, picked.anchor, key) : [key];
    setPicked({ folder, keys: toggled(selected, range, key), anchor });
  };
  const selectAll = (): void => setPicked({ folder, keys: new Set(order) });
  const clear = (): void => setPicked({ folder, keys: new Set() });
  const all = checkState(selected.size, order.length);
  return {
    ...{ selected, toggle, selectAll, clear, all, available: order.length > 0 },
    entries: entries.filter((entry) => selected.has(entryKey(entry))),
    toggleAll: (): void => (all === 'true' ? clear() : selectAll()),
  };
}

export type Selection = ReturnType<typeof useSelection>;

function applyKey(event: KeyboardEvent, selection: Selection): boolean {
  const target = event.target instanceof Element ? event.target : null;
  if (event.defaultPrevented || target?.closest(OWN_KEYS)) return false;
  const all = (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'a';
  if (all && selection.available) selection.selectAll();
  else if (event.key === 'Escape' && selection.selected.size > 0) selection.clear();
  else return false;
  return true;
}

export function useSelectionKeys(
  root: RefObject<HTMLElement | null>,
  selection: Selection,
  mounted: boolean,
): void {
  const latest = useRef(selection);
  latest.current = selection;
  useEffect(() => {
    const node = root.current;
    const onKey = (event: KeyboardEvent): void => {
      if (applyKey(event, latest.current)) event.preventDefault();
    };
    node?.addEventListener('keydown', onKey);
    return () => node?.removeEventListener('keydown', onKey);
  }, [root, mounted]);
}
