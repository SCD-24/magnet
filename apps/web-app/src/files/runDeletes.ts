import type { SharedFile } from '@magnet/api-contract';
import type { SharedFilesApi } from '../sharedFilesApi';

/** Result of a sequential delete. */
export interface DeleteOutcome {
  /** Files deleted before the run ended. */
  deleted: number;
  /** What stopped the run; undefined when every file was deleted. */
  error?: unknown;
}

/**
 * Deletes the files one after the other, each at its listed version, stopping at the first error.
 * @param api - the shared-files client.
 * @param files - the files to delete.
 * @param onProgress - called with the count deleted so far, before each delete and at the end.
 * @returns how many were deleted and the error that stopped the run, if any.
 */
export async function runDeletes(
  api: Pick<SharedFilesApi, 'deleteSharedFile'>,
  files: readonly SharedFile[],
  onProgress: (deleted: number) => void,
): Promise<DeleteOutcome> {
  let deleted = 0;
  for (const file of files) {
    onProgress(deleted);
    try {
      await api.deleteSharedFile(file.path, file.version);
    } catch (error) {
      return { deleted, error };
    }
    deleted += 1;
  }
  onProgress(deleted);
  return { deleted };
}
