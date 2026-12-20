import type { ScrollEntry } from './useThreadScroll';

export function keysOf(entry: ScrollEntry): readonly string[] {
  return [entry.key, ...(entry.also ?? [])];
}

export interface Fresh {
  entries: ScrollEntry[];
  anchored: boolean;
}

export function freshEntries(entries: ScrollEntry[], known: Set<string>, older: boolean): Fresh {
  const seen = (entry: ScrollEntry): boolean => keysOf(entry).some((key) => known.has(key));
  const lastSeen = entries.reduce(
    (last, entry, index) => (!entry.card && seen(entry) ? index : last),
    -1,
  );
  const live = (entry: ScrollEntry, index: number): boolean =>
    !older || entry.card === true || (lastSeen >= 0 && index > lastSeen);
  const fresh = entries.filter((entry, index) => !seen(entry) && live(entry, index));
  return { entries: fresh, anchored: lastSeen >= 0 };
}
