/** Wording of the file and folder management dialogs, in plain sentences. */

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

/** Title of the delete-file dialog. */
export const deleteFileTitle = (name: string): string => `Delete ${name}?`;

/** Status line after a delete. */
export const deletedStatus = (name: string): string => `${name} deleted`;

/** Status line after a move. */
export const movedStatus = (name: string, folderName: string): string =>
  `${name} moved to ${folderName}`;

/** Where a file will land. */
export const newLocation = (path: string): string => `New location: /${path}`;

/** Count of files as words. */
export function fileCountText(count: number): string {
  if (count === 0) return 'no files';
  return count === 1 ? '1 file' : `${String(count)} files`;
}

/** Progress of a folder delete. */
export const progress = (done: number, total: number): string =>
  `Deleting ${String(done)} of ${String(total)}`;

/** Message when a folder delete stopped part-way. */
export const partial = (deleted: number, left: number): string =>
  `Deleted ${deleted === 1 ? '1 file' : `${String(deleted)} files`}. ${String(left)} are left. Reload and try again.`;

/** Generic failure message. */
export const GENERIC_FAILURE = (action: string): string =>
  `Couldn't ${action}. Reload and try again.`;

/** A count and its noun, e.g. `1 item`, `3 folders`. */
const counted = (count: number, noun: string): string =>
  `${String(count)} ${noun}${count === 1 ? '' : 's'}`;

/** Label of the bulk delete button, e.g. `Delete 3 items`. */
export const deleteItemsLabel = (count: number): string => `Delete ${counted(count, 'item')}`;

/** Title of the bulk delete dialog. */
export const deleteItemsTitle = (count: number): string => `${deleteItemsLabel(count)}?`;

/** The visible selection count. */
export const selectedText = (count: number): string => `${String(count)} selected`;

/** Status line after a bulk delete. */
export const itemsDeletedStatus = (count: number): string => `${counted(count, 'item')} deleted`;

/** What a bulk delete removes, e.g. `1 file and 1 folder: 4 files in all`. */
export function selectionFacts(files: number, folders: number, visible: number): string {
  const parts = [
    files > 0 ? counted(files, 'file') : '',
    folders > 0 ? counted(folders, 'folder') : '',
  ].filter((part) => part !== '');
  return `${parts.join(' and ')}: ${fileCountText(visible)} in all`;
}

/** Why a file of a batch delete was not deleted, by reason. */
export const FAILURE_REASONS: Record<'stale' | 'not_found' | 'error' | 'unsent', string> = {
  stale: 'changed since you opened the list',
  not_found: 'no longer exists',
  error: "couldn't be deleted",
  unsent: 'not sent, the request failed',
};
