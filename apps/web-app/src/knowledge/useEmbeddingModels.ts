import { useEffect } from 'react';
import { isUnauthorized, type Api } from '../api';
import { usePatchState } from '../settings/usePatchState';
import type { EmbeddingModelOption } from './knowledgeApi';

export interface EmbeddingModelsState {
  models: EmbeddingModelOption[];
  loading: boolean;
  degraded: boolean;
}

const INITIAL: EmbeddingModelsState = { models: [], loading: false, degraded: false };

export function useEmbeddingModels(
  api: Api,
  onUnauthorized: () => void,
  enabled: boolean,
): EmbeddingModelsState {
  const [state, patch] = usePatchState<EmbeddingModelsState>(INITIAL);

  useEffect(() => {
    if (!enabled || typeof api.listEmbeddingModels !== 'function') return undefined;
    let active = true;
    patch({ loading: true });
    void api
      .listEmbeddingModels()
      .then((res) => {
        if (active) patch({ models: res.models, degraded: res.degraded === true, loading: false });
      })
      .catch((error: unknown) => {
        if (!active) return;
        if (isUnauthorized(error)) onUnauthorized();
        patch({ models: [], degraded: true, loading: false });
      });
    return () => {
      active = false;
    };
  }, [api, enabled, onUnauthorized, patch]);

  return state;
}
