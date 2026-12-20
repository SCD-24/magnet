import { useCallback, useEffect } from 'react';
import { ApiError, isUnauthorized, type Api } from '../api';
import { usePatchState } from '../settings/usePatchState';
import type { PutEmbeddingSetting, RetrievalStatus } from './knowledgeApi';

const HTTP_CONFLICT = 409;
const CONFLICT = 'This setting changed elsewhere. Check it and save again.';
const SAVE_FAILED = 'Could not save this setting. Try again.';

export interface Retrieval {
  status: RetrievalStatus | null | undefined;
  message: string;
  saving: boolean;
  save: (setting: PutEmbeddingSetting) => Promise<void>;
}

interface State {
  status: RetrievalStatus | null | undefined;
  message: string;
  saving: boolean;
}

async function read(api: Api, onUnauthorized: () => void): Promise<RetrievalStatus | null> {
  if (typeof api.getRetrieval !== 'function') return null;
  try {
    return await api.getRetrieval();
  } catch (error) {
    if (isUnauthorized(error)) onUnauthorized();
    return null;
  }
}

export function useRetrieval(api: Api, onUnauthorized: () => void): Retrieval {
  const [state, patch] = usePatchState<State>({ status: undefined, message: '', saving: false });
  const load = useCallback(
    async () => patch({ status: await read(api, onUnauthorized) }),
    [api, onUnauthorized, patch],
  );
  useEffect(() => void load(), [load]);
  const save = async (setting: PutEmbeddingSetting): Promise<void> => {
    if (!state.status) return;
    patch({ saving: true, message: '' });
    try {
      patch({ status: await api.putRetrieval(setting, state.status.embedding.version) });
      patch({ message: 'Saved.' });
    } catch (error) {
      if (isUnauthorized(error)) onUnauthorized();
      const conflict = error instanceof ApiError && error.status === HTTP_CONFLICT;
      patch({ message: conflict ? CONFLICT : SAVE_FAILED });
      if (conflict) await load();
    } finally {
      patch({ saving: false });
    }
  };
  return { ...state, save };
}
