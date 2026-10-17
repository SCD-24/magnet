import { useCallback, useRef, useState } from 'react';
import { ApiError } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import { joinPath } from './folders';

/** Where one upload stands. */
export type UploadStatus = 'uploading' | 'done' | 'exists' | 'error';

/** One file being uploaded or finished. */
export interface UploadItem {
  id: number;
  path: string;
  name: string;
  loaded: number;
  total: number;
  status: UploadStatus;
  /** Text for a failed upload. */
  message?: string;
}

/** Controls of the upload list. */
export interface Uploads {
  items: UploadItem[];
  /** Uploads the files into `folder`, never replacing an existing file. */
  start: (files: readonly File[], folder: string) => void;
  /** Retries an `exists` upload as an overwrite of the file that is there now. */
  replace: (id: number, currentVersion: number) => void;
  dismiss: (id: number) => void;
}

const REASON_TEXT: Record<string, string> = {
  too_large: 'Too large (100 MB limit).',
  quota_exceeded: 'Not enough storage left.',
  invalid_path: 'That file name is not allowed.',
  shared_files_unavailable: 'Shared files are not available right now.',
};
const FALLBACK = 'Upload failed.';

function failure(error: unknown): Pick<UploadItem, 'status' | 'message'> {
  if (error instanceof ApiError) {
    if (error.reason === 'version_mismatch') {
      return { status: 'exists', message: 'A file with this name already exists.' };
    }
    return { status: 'error', message: REASON_TEXT[error.reason] ?? FALLBACK };
  }
  return { status: 'error', message: FALLBACK };
}

type Patch = (id: number, change: Partial<UploadItem>) => void;

/** Sends one file and reports progress and the outcome through `patch`. */
function useRunner(
  api: SharedFilesApi,
  patch: Patch,
  onChanged: () => void,
  onUnauthorized: () => void,
) {
  return useCallback(
    (item: Pick<UploadItem, 'id' | 'path'>, file: File, replaceVersion?: number): void => {
      const { id, path } = item;
      const onProgress = (loaded: number, total: number): void => patch(id, { loaded, total });
      api.uploadSharedFile(path, file, { replaceVersion, onProgress }).then(
        () => {
          patch(id, { status: 'done', loaded: file.size, message: undefined });
          onChanged();
        },
        (error: unknown) => {
          if (error instanceof ApiError && error.code === 'unauthorized') onUnauthorized();
          patch(id, failure(error));
        },
      );
    },
    [api, onChanged, onUnauthorized, patch],
  );
}

/** Items of the queue with the files kept for a later Replace. */
function useQueue() {
  const [items, setItems] = useState<UploadItem[]>([]);
  const next = useRef(0);
  const files = useRef(new Map<number, File>());
  const patch = useCallback<Patch>((id, change) => {
    setItems((current) => current.map((item) => (item.id === id ? { ...item, ...change } : item)));
  }, []);
  const add = useCallback((picked: readonly File[], folder: string): UploadItem[] => {
    const added = picked.map((file): UploadItem => {
      const id = next.current++;
      files.current.set(id, file);
      const path = joinPath(folder, file.name);
      return { id, path, name: file.name, loaded: 0, total: file.size, status: 'uploading' };
    });
    setItems((current) => [...current, ...added]);
    return added;
  }, []);
  const dismiss = useCallback((id: number): void => {
    files.current.delete(id);
    setItems((current) => current.filter((item) => item.id !== id));
  }, []);
  return { items, files, patch, add, dismiss };
}

interface ReplaceDeps {
  items: readonly UploadItem[];
  files: { current: Map<number, File> };
  patch: Patch;
  run: ReturnType<typeof useRunner>;
}

/** Retries an upload that hit an existing file as an overwrite of `currentVersion`. */
function useReplace({ items, files, patch, run }: ReplaceDeps): Uploads['replace'] {
  return useCallback(
    (id, currentVersion) => {
      const file = files.current.get(id);
      const item = items.find((candidate) => candidate.id === id);
      if (!file || !item) return;
      patch(id, { status: 'uploading', loaded: 0, message: undefined });
      run(item, file, currentVersion);
    },
    [files, items, patch, run],
  );
}

/**
 * Upload queue with per-file progress.
 * @param api - shared-files client.
 * @param onChanged - called after each successful upload so the list reloads.
 * @param onUnauthorized - called when the session ended.
 * @returns the items and their controls.
 */
export function useUploads(
  api: SharedFilesApi,
  onChanged: () => void,
  onUnauthorized: () => void,
): Uploads {
  const { items, files, patch, add, dismiss } = useQueue();
  const run = useRunner(api, patch, onChanged, onUnauthorized);
  const start = useCallback(
    (picked: readonly File[], folder: string): void => {
      const added = add(picked, folder);
      added.forEach((item, index) => run(item, picked[index] as File));
    },
    [add, run],
  );
  const replace = useReplace({ items, files, patch, run });
  return { items, start, replace, dismiss };
}
