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

/** Name of the placeholder file that keeps an otherwise empty folder alive. */
export const KEEP_NAME = '.keep';

function isKeep(path: string): boolean {
  return path.slice(path.lastIndexOf('/') + 1) === KEEP_NAME;
}

function addToFolder(
  folders: Map<string, FolderEntry>,
  name: string,
  path: string,
  file: SharedFile,
): void {
  const known = folders.get(name);
  folders.set(name, {
    kind: 'folder',
    name,
    path,
    count: (known?.count ?? 0) + (isKeep(file.path) ? 0 : 1),
    latest: known ? newer(known.latest, file) : file,
  });
}

/** Root folder holding the agents' own files; listed last and labelled apart from the user's. */
export const AGENTS_FOLDER = 'agents';

/** Label shown for the agents folder at the root. */
export const AGENTS_FOLDER_LABEL = 'Agent folders';

/**
 * Rows of one folder: its direct files and the sub-folders implied by deeper paths. Folders come
 * first, each group sorted by name. At the root the agents folder comes after everything else.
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
      if (rest === KEEP_NAME) continue;
      direct.push({ kind: 'file', name: rest, path: file.path, file });
      continue;
    }
    const name = rest.slice(0, slash);
    addToFolder(folders, name, `${prefix}${name}`, file);
  }
  return orderRows([...folders.values()], direct, folder === '');
}

/** Folders then files, each by name; at the root the agents folder goes last. */
function orderRows(folders: FolderEntry[], direct: FileEntry[], atRoot: boolean): Entry[] {
  const byName = (a: Entry, b: Entry): number => a.name.localeCompare(b.name);
  const sorted = folders.sort(byName);
  if (!atRoot) return [...sorted, ...direct.sort(byName)];
  const own = sorted.filter((entry) => entry.path !== AGENTS_FOLDER);
  const agentFolders = sorted.filter((entry) => entry.path === AGENTS_FOLDER);
  return [...own, ...direct.sort(byName), ...agentFolders];
}

/** Every file below a folder, placeholders included. */
export function filesUnder(files: readonly SharedFile[], folder: string): SharedFile[] {
  return files.filter((file) => file.path.startsWith(`${folder}/`));
}

/** Number of files below a folder, not counting placeholders. */
export function visibleCount(files: readonly SharedFile[], folder: string): number {
  return filesUnder(files, folder).filter((file) => !isKeep(file.path)).length;
}

/** A folder in the Move dialog's list. */
export interface FolderNode {
  path: string;
  name: string;
  /** 0 for a top-level folder. */
  depth: number;
}

/** Every folder implied by the paths, ancestors included, sorted by path. */
export function folderTree(files: readonly SharedFile[]): FolderNode[] {
  const paths = new Set<string>();
  for (const file of files) {
    const parts = file.path.split('/').slice(0, -1);
    parts.forEach((_, i) => paths.add(parts.slice(0, i + 1).join('/')));
  }
  return [...paths]
    .sort((a, b) => a.localeCompare(b))
    .map((path) => {
      const parts = path.split('/');
      return { path, name: parts[parts.length - 1] ?? path, depth: parts.length - 1 };
    });
}

/** True for the folders the app owns: uploads and agents. */
export function isProtectedRoot(path: string): boolean {
  return path === 'uploads' || path === AGENTS_FOLDER;
}

/** True when some file lies below the folder; the root always exists. */
export function folderExists(files: readonly SharedFile[], path: string): boolean {
  return path === '' || filesUnder(files, path).length > 0;
}

/** True when removing the paths leaves the folder with no files at all, placeholder included. */
export function wouldVanish(
  files: readonly SharedFile[],
  folder: string,
  removedPaths: readonly string[],
): boolean {
  if (folder === '') return false;
  return filesUnder(files, folder).every((file) => removedPaths.includes(file.path));
}

/** The folder, or its closest ancestor that still exists; '' when none does. */
export function nearestFolder(files: readonly SharedFile[], folder: string): string {
  let current = folder;
  while (current !== '' && !folderExists(files, current)) {
    current = current.slice(0, Math.max(current.lastIndexOf('/'), 0));
  }
  return current;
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
    crumbs.push({ name: path === AGENTS_FOLDER ? AGENTS_FOLDER_LABEL : name, path });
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
