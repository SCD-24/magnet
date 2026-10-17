import type { SharedFile } from '@magnet/api-contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import type { StreamFactory } from '../stream';

const EVENT_PREFIX = 'shared_file.';
const LOAD_FAILED = 'Could not load the shared files.';

/** Loaded list and where loading stands. */
interface Loaded {
  phase: 'loading' | 'ready' | 'error';
  files: SharedFile[];
  error?: string;
}

/** State of the shared files list. */
export interface SharedFilesState extends Loaded {
  /** Reloads the list without showing the loading state. */
  refresh: () => void;
  /** Reloads the list from scratch, e.g. after an error. */
  retry: () => void;
}

/** Dependencies of {@link useSharedFiles}. */
export interface SharedFilesDeps {
  api: SharedFilesApi;
  stream: StreamFactory;
  onUnauthorized: () => void;
}

type SetState = (update: (current: Loaded) => Loaded) => void;

function onFailure(error: unknown, onUnauthorized: () => void, setState: SetState): void {
  if (error instanceof ApiError && error.code === 'unauthorized') onUnauthorized();
  else setState((current) => ({ ...current, phase: 'error', error: LOAD_FAILED }));
}

/** Loads the full list; a newer load makes older answers stale. */
function useLoader(api: SharedFilesApi, onUnauthorized: () => void) {
  const [state, setState] = useState<Loaded>({ phase: 'loading', files: [] });
  const latest = useRef(0);
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;
  const load = useCallback(
    (quiet: boolean) => {
      const id = ++latest.current;
      if (!quiet) setState((current) => ({ ...current, phase: 'loading', error: undefined }));
      api.listAllSharedFiles().then(
        (files) => id === latest.current && setState({ phase: 'ready', files }),
        (error: unknown) =>
          id === latest.current && onFailure(error, unauthorized.current, setState),
      );
    },
    [api],
  );
  useEffect(() => {
    load(false);
    return () => {
      latest.current += 1;
    };
  }, [load]);
  return { state, load, unauthorized };
}

/**
 * Loads every shared file and reloads on each `shared_file.*` stream event and after a reconnect.
 * @param deps - client, stream and the unauthorized handler.
 * @returns the list state.
 */
export function useSharedFiles({ api, stream, onUnauthorized }: SharedFilesDeps): SharedFilesState {
  const { state, load, unauthorized } = useLoader(api, onUnauthorized);
  useEffect(() => {
    return stream({
      onEvent: (event) => {
        if (event.type.startsWith(EVENT_PREFIX)) load(true);
      },
      onAuthError: () => unauthorized.current(),
      onReconnect: () => load(true),
    });
  }, [stream, load, unauthorized]);
  return {
    ...state,
    refresh: useCallback(() => load(true), [load]),
    retry: useCallback(() => load(false), [load]),
  };
}
