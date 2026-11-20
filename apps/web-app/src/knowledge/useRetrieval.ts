import { useCallback, useEffect } from 'react';
import { ApiError, isUnauthorized, type Api } from '../api';
import { usePatchState } from '../settings/usePatchState';
import type { PutEmbeddingSetting, RetrievalStatus } from './knowledgeApi';

const HTTP_CONFLICT = 409;
const CONFLICT = 'This setting changed elsewhere. Check it and save again.';
const SAVE_FAILED = 'Could not save this setting. Try again.';

/** What useRetrieval returns. */
export interface Retrieval {
  /** Undefined until the first load ends; null when the feature is off or the load failed. */
  status: RetrievalStatus | null | undefined;
  /** Result of the last save. */
  message: string;
  saving: boolean;
  /** Saves the setting at the loaded version; a stale version reloads and says so. */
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

/**
 * Loads the user's retrieval status and saves the embedding setting.
 * @param api - backend client; one without the retrieval calls counts as the feature being off.
 * @param onUnauthorized - called when the session ended.
 * @returns the status, the last save message and the save action.
 */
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
