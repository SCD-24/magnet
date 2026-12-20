import type { BatchDeleteSharedFileResult, SharedFile } from '@magnet/api-contract';
import { isUnauthorized } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';

export const BATCH_DELETE_LIMIT = 500;

export type DeleteFailureReason = 'stale' | 'not_found' | 'error' | 'unsent';

export interface DeleteFailure {
  path: string;
  reason: DeleteFailureReason;
}

export interface DeleteOutcome {
  deleted: number;
  failures: DeleteFailure[];
  requestError?: unknown;
}

type BatchApi = Pick<SharedFilesApi, 'batchDeleteSharedFiles'>;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    out.push(items.slice(start, start + size));
  }
  return out;
}

function addResults(outcome: DeleteOutcome, results: readonly BatchDeleteSharedFileResult[]): void {
  for (const { path, status } of results) {
    if (status === 'deleted') outcome.deleted += 1;
    else outcome.failures.push({ path, reason: status });
  }
}

function addUnsent(outcome: DeleteOutcome, files: readonly SharedFile[]): void {
  for (const { path } of files) outcome.failures.push({ path, reason: 'unsent' });
}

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
