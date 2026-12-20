import type { SharedFile } from '@magnet/api-contract';
import { filesUnder, isProtectedRoot, visibleCount, type Entry } from './folders';

export const entryKey = (entry: Entry): string => `${entry.kind}:${entry.path}`;

export function isSelectable(entry: Entry): boolean {
  return entry.kind === 'file' || !isProtectedRoot(entry.path);
}

export function selectableKeys(entries: readonly Entry[]): string[] {
  return entries.filter(isSelectable).map(entryKey);
}

export function rangeKeys(order: readonly string[], anchor: string | undefined, target: string) {
  const from = anchor === undefined ? -1 : order.indexOf(anchor);
  const to = order.indexOf(target);
  if (from < 0 || to < 0) return [target];
  return order.slice(Math.min(from, to), Math.max(from, to) + 1);
}

export interface DeletePlan {
  targets: SharedFile[];
  files: number;
  folders: number;
  visible: number;
}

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
