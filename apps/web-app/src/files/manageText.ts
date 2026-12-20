export const EMPTY_FOLDER = 'This folder is empty';
export const STALE_FILE = 'This file changed since you opened the list. Reload and try again.';
export const MOVE_EXISTS = 'A file with that name is already in that folder';
export const CANNOT_UNDO = "This can't be undone.";
export const VANISH =
  'This folder will disappear when it has no files. Use New folder to keep an empty one.';
export const AGENT_FOLDER = "This is an agent's folder.";
export const ROOM_FOLDER = "This is a room's folder.";
export const UPLOADS_WARNING =
  "This file is attached to a chat message. After moving it, the message's link will not open it.";
export const NOT_FOUND = 'This file no longer exists. Reload and try again.';
export const INVALID_PATH = 'That location is not allowed for files. Pick another folder.';

export const deleteFileTitle = (name: string): string => `Delete ${name}?`;

export const deletedStatus = (name: string): string => `${name} deleted`;

export const movedStatus = (name: string, folderName: string): string =>
  `${name} moved to ${folderName}`;

export const newLocation = (path: string): string => `New location: /${path}`;

export function fileCountText(count: number): string {
  if (count === 0) return 'no files';
  return count === 1 ? '1 file' : `${String(count)} files`;
}

export const progress = (done: number, total: number): string =>
  `Deleting ${String(done)} of ${String(total)}`;

export const partial = (deleted: number, left: number): string =>
  `Deleted ${deleted === 1 ? '1 file' : `${String(deleted)} files`}. ${String(left)} are left. Reload and try again.`;

export const GENERIC_FAILURE = (action: string): string =>
  `Couldn't ${action}. Reload and try again.`;

const counted = (count: number, noun: string): string =>
  `${String(count)} ${noun}${count === 1 ? '' : 's'}`;

export const deleteItemsLabel = (count: number): string => `Delete ${counted(count, 'item')}`;

export const deleteItemsTitle = (count: number): string => `${deleteItemsLabel(count)}?`;

export const selectedText = (count: number): string => `${String(count)} selected`;

export const itemsDeletedStatus = (count: number): string => `${counted(count, 'item')} deleted`;

export function selectionFacts(files: number, folders: number, visible: number): string {
  const parts = [
    files > 0 ? counted(files, 'file') : '',
    folders > 0 ? counted(folders, 'folder') : '',
  ].filter((part) => part !== '');
  return `${parts.join(' and ')}: ${fileCountText(visible)} in all`;
}

export const FAILURE_REASONS: Record<'stale' | 'not_found' | 'error' | 'unsent', string> = {
  stale: 'changed since you opened the list',
  not_found: 'no longer exists',
  error: "couldn't be deleted",
  unsent: 'not sent, the request failed',
};
