import type { SharedFile } from '@magnet/api-contract';

const KIB = 1024;
/** Sizes from this value up show no decimal. */
const WHOLE_FROM = 10;
const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/** A folder row: folders are derived from the file paths, they are not stored. */
export interface FolderEntry {
  kind: 'folder';
  /** Last path segment: the id for a room or agent folder. */
  name: string;
  /** Folder path without a trailing slash. */
  path: string;
  /** Text shown for the folder: its name, or the room title or agent handle. */
  label: string;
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

/** The text a row shows for its entry: a folder's label, a file's name. */
export const entryLabel = (entry: Entry): string =>
  entry.kind === 'folder' ? entry.label : entry.name;

/** One step of the breadcrumb trail. */
export interface Crumb {
  name: string;
  /** Folder path; '' is the root. */
  path: string;
}

/** Display names of the agents and rooms that own a folder, by id. A missing id shows the id. */
export interface FolderNames {
  agents: ReadonlyMap<string, string>;
  rooms: ReadonlyMap<string, string>;
}

/** No names known: every room and agent folder shows its id. */
export const NO_NAMES: FolderNames = { agents: new Map(), rooms: new Map() };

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
  names: FolderNames,
): void {
  const known = folders.get(name);
  folders.set(name, {
    kind: 'folder',
    name,
    path,
    label: folderLabel(path, names),
    count: (known?.count ?? 0) + (isKeep(file.path) ? 0 : 1),
    latest: known ? newer(known.latest, file) : file,
  });
}

/** Root folder holding the agents' own files; listed after the user's and labelled apart. */
export const AGENTS_FOLDER = 'agents';

/** Label shown for the agents folder at the root. */
export const AGENTS_FOLDER_LABEL = 'Agent folders';

/** Root folder holding the rooms' own files; listed after the agents folder and labelled apart. */
export const ROOMS_FOLDER = 'rooms';

/** Label shown for the rooms folder at the root. */
export const ROOMS_FOLDER_LABEL = 'Room folders';

/** Path segments of a folder directly under the root: 'agents/x' has two. */
const ROOT_CHILD_SEGMENTS = 2;

/**
 * Text shown for a folder: at the root of the agents or rooms folder its label, one level below
 * it the agent's handle or the room's title (the id when unknown); any other folder its name.
 * @param path - folder path without a trailing slash.
 * @param names - display names by id; NO_NAMES when none are known.
 * @returns the text to show.
 */
export function folderLabel(path: string, names: FolderNames = NO_NAMES): string {
  const parts = path.split('/');
  const name = parts[parts.length - 1] ?? path;
  if (parts.length === 1 && path === AGENTS_FOLDER) return AGENTS_FOLDER_LABEL;
  if (parts.length === 1 && path === ROOMS_FOLDER) return ROOMS_FOLDER_LABEL;
  if (parts.length !== ROOT_CHILD_SEGMENTS) return name;
  if (parts[0] === AGENTS_FOLDER) return names.agents.get(name) ?? name;
  if (parts[0] === ROOMS_FOLDER) return names.rooms.get(name) ?? name;
  return name;
}

/**
 * Rows of one folder: its direct files and the sub-folders implied by deeper paths. Folders come
 * first, each group sorted by name. At the root the agents and rooms folders come after everything
 * else, in that order.
 * @param files - every file of the shared folder.
 * @param folder - folder path without a trailing slash; '' is the root.
 * @param names - display names of the agents and rooms; none by default.
 * @returns the rows to show.
 */
export function listFolder(
  files: readonly SharedFile[],
  folder: string,
  names: FolderNames = NO_NAMES,
): Entry[] {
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
    addToFolder(folders, name, `${prefix}${name}`, file, names);
  }
  return orderRows([...folders.values()], direct, folder === '');
}

/** Folders then files, each by name; at the root the agents and rooms folders go last. */
function orderRows(folders: FolderEntry[], direct: FileEntry[], atRoot: boolean): Entry[] {
  const byName = (a: Entry, b: Entry): number => a.name.localeCompare(b.name);
  const sorted = folders.sort(byName);
  if (!atRoot) return [...sorted, ...direct.sort(byName)];
  const own = sorted.filter((entry) => !isAppRootFolder(entry.path));
  const agentFolders = sorted.filter((entry) => entry.path === AGENTS_FOLDER);
  const roomFolders = sorted.filter((entry) => entry.path === ROOMS_FOLDER);
  return [...own, ...direct.sort(byName), ...agentFolders, ...roomFolders];
}

/** True for the agents and rooms roots, which are listed last at the root. */
function isAppRootFolder(path: string): boolean {
  return path === AGENTS_FOLDER || path === ROOMS_FOLDER;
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
  /** Text shown for the folder; see folderLabel. */
  name: string;
  /** 0 for a top-level folder. */
  depth: number;
}

/**
 * Every folder implied by the paths, ancestors included, sorted by path.
 * @param files - every file of the shared folder.
 * @param names - display names of the agents and rooms; none by default.
 * @returns the folders, each with its depth and shown name.
 */
export function folderTree(
  files: readonly SharedFile[],
  names: FolderNames = NO_NAMES,
): FolderNode[] {
  const paths = new Set<string>();
  for (const file of files) {
    const parts = file.path.split('/').slice(0, -1);
    parts.forEach((_, i) => paths.add(parts.slice(0, i + 1).join('/')));
  }
  return [...paths]
    .sort((a, b) => a.localeCompare(b))
    .map((path) => ({ path, name: folderLabel(path, names), depth: path.split('/').length - 1 }));
}

/** True for the folders the app owns: uploads, agents and rooms. */
export function isProtectedRoot(path: string): boolean {
  return path === 'uploads' || path === AGENTS_FOLDER || path === ROOMS_FOLDER;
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
 * @param names - display names of the agents and rooms; none by default.
 * @returns the root followed by one crumb per segment.
 */
export function breadcrumbs(folder: string, names: FolderNames = NO_NAMES): Crumb[] {
  const crumbs: Crumb[] = [{ name: 'Shared files', path: '' }];
  let path = '';
  for (const name of folder.split('/').filter((segment) => segment !== '')) {
    path = path === '' ? name : `${path}/${name}`;
    crumbs.push({ name: folderLabel(path, names), path });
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
