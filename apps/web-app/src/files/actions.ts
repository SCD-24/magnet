import { ApiError } from '../api';
import type { FileEntry, FolderEntry } from './folders';
import { GENERIC_FAILURE, INVALID_PATH, MOVE_EXISTS, NOT_FOUND, STALE_FILE } from './manageText';

const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_PRECONDITION_FAILED = 412;

/** The action a table row asked for. */
export type RowAction =
  | { type: 'delete-file' | 'move-file'; entry: FileEntry }
  | { type: 'delete-folder'; entry: FolderEntry };

/**
 * Plain-sentence message for a failed file action.
 * @param error - what the call rejected with.
 * @param action - the action, e.g. 'delete file' or 'move file'.
 * @returns the message to show.
 */
export function describeFileError(error: unknown, action: string): string {
  if (error instanceof ApiError) {
    if (error.status === HTTP_PRECONDITION_FAILED) return STALE_FILE;
    if (error.status === HTTP_NOT_FOUND) return NOT_FOUND;
    if (error.status === HTTP_CONFLICT && action.startsWith('move')) return MOVE_EXISTS;
    if (error.status === HTTP_BAD_REQUEST) return INVALID_PATH;
  }
  return GENERIC_FAILURE(action);
}
