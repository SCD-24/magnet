import type { SharedFile } from '@magnet/api-contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isUnauthorized } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import type { StreamFactory } from '../stream';

const EVENT_PREFIX = 'shared_file.';
const LOAD_FAILED = 'Could not load the shared files.';

interface Loaded {
  phase: 'loading' | 'ready' | 'error';
  files: SharedFile[];
  error?: string;
}

export interface SharedFilesState extends Loaded {
  refresh: () => void;
  retry: () => void;
}

export interface SharedFilesDeps {
  api: SharedFilesApi;
  stream: StreamFactory;
  onUnauthorized: () => void;
}

type SetState = (update: (current: Loaded) => Loaded) => void;

function onFailure(error: unknown, onUnauthorized: () => void, setState: SetState): void {
  if (isUnauthorized(error)) onUnauthorized();
  else setState((current) => ({ ...current, phase: 'error', error: LOAD_FAILED }));
}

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
