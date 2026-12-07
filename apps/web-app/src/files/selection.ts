import type { SharedFile } from '@magnet/api-contract';
import { filesUnder, isProtectedRoot, visibleCount, type Entry } from './folders';

/** Key of a row in the selection; a file and a folder of the same path stay apart. */
export const entryKey = (entry: Entry): string => `${entry.kind}:${entry.path}`;

/** True when the row can be selected: everything but the app-owned folders. */
export function isSelectable(entry: Entry): boolean {
  return entry.kind === 'file' || !isProtectedRoot(entry.path);
}

/** Keys of the selectable rows, in table order. */
export function selectableKeys(entries: readonly Entry[]): string[] {
  return entries.filter(isSelectable).map(entryKey);
}

/**
 * Keys from the anchor to the target, inclusive and in table order.
 * @param order - selectable keys in table order.
 * @param anchor - the last row clicked without Shift, if any.
 * @param target - the row shift-clicked.
 * @returns the range; just the target when the anchor is unknown.
 */
export function rangeKeys(order: readonly string[], anchor: string | undefined, target: string) {
  const from = anchor === undefined ? -1 : order.indexOf(anchor);
  const to = order.indexOf(target);
  if (from < 0 || to < 0) return [target];
  return order.slice(Math.min(from, to), Math.max(from, to) + 1);
}

/** What a bulk delete removes. */
export interface DeletePlan {
  /** Every file to delete, placeholders included, each once. */
  targets: SharedFile[];
  /** Selected file rows. */
  files: number;
  /** Selected folder rows. */
  folders: number;
  /** Files the user sees going, placeholders left out. */
  visible: number;
}

/**
 * Expands the selected rows to the files to delete: a file row is itself, a folder row is every
 * file below it in the loaded (complete) list.
 * @param files - every file of the shared folder.
 * @param entries - the selected rows.
 * @returns the targets and the counts the confirmation shows.
 */
export function deletePlan(files: readonly SharedFile[], entries: readonly Entry[]): DeletePlan {
  const byPath = new Map<string, SharedFile>();
  let visible = 0;
  for (const entry of entries) {
    const own = entry.kind === 'file' ? [entry.file] : filesUnder(files, entry.path);
    for (const target of own) byPath.set(target.path, target);
    visible += entry.kind === 'file' ? 1 : visibleCount(files, entry.path);
  }
  const folders = entries.filter((entry) => entry.kind === 'folder').length;
  return { targets: [...byPath.values()], files: entries.length - folders, folders, visible };
}
