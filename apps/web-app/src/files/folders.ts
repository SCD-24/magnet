import type { SharedFile } from '@magnet/api-contract';

const KIB = 1024;
const WHOLE_FROM = 10;
const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

export interface FolderEntry {
  kind: 'folder';
  name: string;
  path: string;
  label: string;
  count: number;
  latest: SharedFile;
}

export interface FileEntry {
  kind: 'file';
  name: string;
  path: string;
  file: SharedFile;
}

export type Entry = FolderEntry | FileEntry;

export const entryLabel = (entry: Entry): string =>
  entry.kind === 'folder' ? entry.label : entry.name;

export interface Crumb {
  name: string;
  path: string;
}

export interface FolderNames {
  agents: ReadonlyMap<string, string>;
  rooms: ReadonlyMap<string, string>;
}

export const NO_NAMES: FolderNames = { agents: new Map(), rooms: new Map() };

function newer(a: SharedFile, b: SharedFile): SharedFile {
  return Date.parse(b.updated_at) > Date.parse(a.updated_at) ? b : a;
}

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

export const AGENTS_FOLDER = 'agents';

export const AGENTS_FOLDER_LABEL = 'Agent folders';

export const ROOMS_FOLDER = 'rooms';

export const ROOMS_FOLDER_LABEL = 'Room folders';

const ROOT_CHILD_SEGMENTS = 2;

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

function orderRows(folders: FolderEntry[], direct: FileEntry[], atRoot: boolean): Entry[] {
  const byName = (a: Entry, b: Entry): number => a.name.localeCompare(b.name);
  const sorted = folders.sort(byName);
  if (!atRoot) return [...sorted, ...direct.sort(byName)];
  const own = sorted.filter((entry) => !isAppRootFolder(entry.path));
  const agentFolders = sorted.filter((entry) => entry.path === AGENTS_FOLDER);
  const roomFolders = sorted.filter((entry) => entry.path === ROOMS_FOLDER);
  return [...own, ...direct.sort(byName), ...agentFolders, ...roomFolders];
}

function isAppRootFolder(path: string): boolean {
  return path === AGENTS_FOLDER || path === ROOMS_FOLDER;
}

export function filesUnder(files: readonly SharedFile[], folder: string): SharedFile[] {
  return files.filter((file) => file.path.startsWith(`${folder}/`));
}

export function visibleCount(files: readonly SharedFile[], folder: string): number {
  return filesUnder(files, folder).filter((file) => !isKeep(file.path)).length;
}

export interface FolderNode {
  path: string;
  name: string;
  depth: number;
}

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

export function isProtectedRoot(path: string): boolean {
  return path === 'uploads' || path === AGENTS_FOLDER || path === ROOMS_FOLDER;
}

export function folderExists(files: readonly SharedFile[], path: string): boolean {
  return path === '' || filesUnder(files, path).length > 0;
}

export function wouldVanish(
  files: readonly SharedFile[],
  folder: string,
  removedPaths: readonly string[],
): boolean {
  if (folder === '') return false;
  return filesUnder(files, folder).every((file) => removedPaths.includes(file.path));
}

export function nearestFolder(files: readonly SharedFile[], folder: string): string {
  let current = folder;
  while (current !== '' && !folderExists(files, current)) {
    current = current.slice(0, Math.max(current.lastIndexOf('/'), 0));
  }
  return current;
}

export function breadcrumbs(folder: string, names: FolderNames = NO_NAMES): Crumb[] {
  const crumbs: Crumb[] = [{ name: 'Shared files', path: '' }];
  let path = '';
  for (const name of folder.split('/').filter((segment) => segment !== '')) {
    path = path === '' ? name : `${path}/${name}`;
    crumbs.push({ name: folderLabel(path, names), path });
  }
  return crumbs;
}

export function joinPath(folder: string, name: string): string {
  return folder === '' ? name : `${folder}/${name}`;
}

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

export function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
