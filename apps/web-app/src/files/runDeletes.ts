import type { BatchDeleteSharedFileResult, SharedFile } from '@magnet/api-contract';
import { isUnauthorized } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';

/** Most items one batch delete request carries (the server's cap). */
export const BATCH_DELETE_LIMIT = 500;

/** Why a file was not deleted; `unsent` when its whole chunk was refused. */
export type DeleteFailureReason = 'stale' | 'not_found' | 'error' | 'unsent';

/** A file the run did not delete. */
export interface DeleteFailure {
  path: string;
  reason: DeleteFailureReason;
}

/** Result of a batched delete. */
export interface DeleteOutcome {
  /** Files deleted. */
  deleted: number;
  /** Every file not deleted, in the order sent. */
  failures: DeleteFailure[];
  /** The last refusal of a whole chunk, if any. */
  requestError?: unknown;
}

type BatchApi = Pick<SharedFilesApi, 'batchDeleteSharedFiles'>;

/** Splits `items` into runs of at most `size`. */
function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    out.push(items.slice(start, start + size));
  }
  return out;
}

/** Adds one chunk's per-item results to the outcome. */
function addResults(outcome: DeleteOutcome, results: readonly BatchDeleteSharedFileResult[]): void {
  for (const { path, status } of results) {
    if (status === 'deleted') outcome.deleted += 1;
    else outcome.failures.push({ path, reason: status });
  }
}

/** Marks every file of `files` unsent. */
function addUnsent(outcome: DeleteOutcome, files: readonly SharedFile[]): void {
  for (const { path } of files) outcome.failures.push({ path, reason: 'unsent' });
}

/**
 * Deletes the files through the batch call, 500 at a time, each at its listed version (as the
 * single delete sends it). A failed item or a refused chunk is recorded and the run goes on; only
 * an ended session (401) stops it, leaving the rest unsent.
 * @param api - the shared-files client.
 * @param files - the files to delete.
 * @param onProgress - called with the count of files handled so far, before each chunk and at the end.
 * @returns how many were deleted, every file that was not and the last chunk refusal.
 */
export async function runDeletes(
  api: BatchApi,
  files: readonly SharedFile[],
  onProgress: (handled: number) => void,
): Promise<DeleteOutcome> {
  const outcome: DeleteOutcome = { deleted: 0, failures: [] };
  const parts = chunks(files, BATCH_DELETE_LIMIT);
  for (const [index, part] of parts.entries()) {
    onProgress(index * BATCH_DELETE_LIMIT);
    try {
      const items = part.map(({ path, version }) => ({ path, version }));
      addResults(outcome, (await api.batchDeleteSharedFiles(items)).results);
    } catch (error) {
      outcome.requestError = error;
      if (isUnauthorized(error)) {
        addUnsent(outcome, parts.slice(index).flat());
        return outcome;
      }
      addUnsent(outcome, part);
    }
  }
  onProgress(files.length);
  return outcome;
}
