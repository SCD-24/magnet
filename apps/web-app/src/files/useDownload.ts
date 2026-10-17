import { useCallback, useState } from 'react';
import { ApiError } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import { saveFile } from './download';

const DOWNLOAD_FAILED = 'Could not download that file.';

/** Download action and its last error. */
export interface Download {
  error?: string;
  start: (path: string) => void;
  clear: () => void;
}

/**
 * Downloads files through the API and saves them.
 * @param api - shared-files client.
 * @param onUnauthorized - called when the session ended.
 * @returns the action and the last error text.
 */
export function useDownload(api: SharedFilesApi, onUnauthorized: () => void): Download {
  const [error, setError] = useState<string | undefined>();
  const start = useCallback(
    (path: string): void => {
      setError(undefined);
      api.downloadSharedFile(path).then(saveFile, (failure: unknown) => {
        if (failure instanceof ApiError && failure.code === 'unauthorized') onUnauthorized();
        else setError(DOWNLOAD_FAILED);
      });
    },
    [api, onUnauthorized],
  );
  return { error, start, clear: useCallback(() => setError(undefined), []) };
}
