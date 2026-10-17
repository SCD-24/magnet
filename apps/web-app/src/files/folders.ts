import type { SharedFile } from '@magnet/api-contract';

const KIB = 1024;
/** Sizes from this value up show no decimal. */
const WHOLE_FROM = 10;
const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/** A folder row: folders are derived from the file paths, they are not stored. */
export interface FolderEntry {
  kind: 'folder';
  name: string;
  /** Folder path without a trailing slash. */
  path: string;
  /** Number of files below the folder. */
  count: number;
  /** Newest change below the folder. */
  latest: SharedFile;
}

/** A file row. */
export interface FileEntry {
  kind: 'file';
  name: string;
  path: string;
  file: SharedFile;
}

/** One row of the table. */
export type Entry = FolderEntry | FileEntry;

/** One step of the breadcrumb trail. */
export interface Crumb {
  name: string;
  /** Folder path; '' is the root. */
  path: string;
}

function newer(a: SharedFile, b: SharedFile): SharedFile {
  return Date.parse(b.updated_at) > Date.parse(a.updated_at) ? b : a;
}

/**
 * Rows of one folder: its direct files and the sub-folders implied by deeper paths. Folders come
 * first, each group sorted by name.
 * @param files - every file of the shared folder.
 * @param folder - folder path without a trailing slash; '' is the root.
 * @returns the rows to show.
 */
export function listFolder(files: readonly SharedFile[], folder: string): Entry[] {
  const prefix = folder === '' ? '' : `${folder}/`;
  const folders = new Map<string, FolderEntry>();
  const direct: FileEntry[] = [];
  for (const file of files) {
    if (!file.path.startsWith(prefix)) continue;
    const rest = file.path.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash < 0) {
      direct.push({ kind: 'file', name: rest, path: file.path, file });
      continue;
    }
    const name = rest.slice(0, slash);
    const known = folders.get(name);
    folders.set(name, {
      kind: 'folder',
      name,
      path: `${prefix}${name}`,
      count: (known?.count ?? 0) + 1,
      latest: known ? newer(known.latest, file) : file,
    });
  }
  const byName = (a: Entry, b: Entry): number => a.name.localeCompare(b.name);
  return [...[...folders.values()].sort(byName), ...direct.sort(byName)];
}

/**
 * Breadcrumb trail of a folder, starting at the root.
 * @param folder - folder path without a trailing slash.
 * @returns the root followed by one crumb per segment.
 */
export function breadcrumbs(folder: string): Crumb[] {
  const crumbs: Crumb[] = [{ name: 'Shared files', path: '' }];
  let path = '';
  for (const name of folder.split('/').filter((segment) => segment !== '')) {
    path = path === '' ? name : `${path}/${name}`;
    crumbs.push({ name, path });
  }
  return crumbs;
}

/**
 * Path of a new file in a folder.
 * @param folder - folder path; '' is the root.
 * @param name - file name.
 * @returns the full path.
 */
export function joinPath(folder: string, name: string): string {
  return folder === '' ? name : `${folder}/${name}`;
}

/**
 * Human-readable size, e.g. `1.5 KB`.
 * @param bytes - size in bytes.
 * @returns the text.
 */
export function formatSize(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= KIB && unit < SIZE_UNITS.length - 1) {
    value /= KIB;
    unit += 1;
  }
  const text = unit === 0 || value >= WHOLE_FROM ? String(Math.round(value)) : value.toFixed(1);
  return `${text} ${SIZE_UNITS[unit] ?? 'B'}`;
}

/**
 * Date and time of a change in the viewer's locale.
 * @param iso - ISO timestamp.
 * @returns the text.
 */
export function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
