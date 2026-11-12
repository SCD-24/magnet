/** Wording of the file and folder management dialogs, in plain sentences. */

export const EMPTY_FOLDER = 'This folder is empty';
export const STALE_FILE = 'This file changed since you opened the list. Reload and try again.';
export const MOVE_EXISTS = 'A file with that name is already in that folder';
export const CANNOT_UNDO = "This can't be undone.";
export const VANISH =
  'This folder will disappear when it has no files. Use New folder to keep an empty one.';
export const AGENT_FOLDER = "This is an agent's folder.";
export const TOO_MANY = 'This folder has more than 200 files. Delete some first.';
/** Most files a folder delete handles. */
export const MAX_FOLDER_FILES = 200;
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
