import type { ScrollEntry } from './useThreadScroll';

/**
 * Every key an entry answers to.
 * @param entry - a list entry.
 * @returns its key and the other ids it holds.
 */
export function keysOf(entry: ScrollEntry): readonly string[] {
  return [entry.key, ...(entry.also ?? [])];
}

/** The entries not seen before, and whether any message seen before is still listed. */
export interface Fresh {
  entries: ScrollEntry[];
  anchored: boolean;
}

/**
 * The entries that count as new since the last render. While older history loads, a new message
 * is only one that follows every message already seen (anything above them is older history);
 * approval cards are always new.
 * @param entries - the entries now listed.
 * @param known - keys seen in the last render.
 * @param older - true while an older page is loading or has just landed.
 * @returns the new entries.
 */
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
