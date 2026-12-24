import { useEffect } from 'react';
import { isUnauthorized, type Api } from '../api';
import { usePatchState } from '../settings/usePatchState';
import type { EmbeddingModelOption } from './knowledgeApi';

export interface EmbeddingModelsState {
  models: EmbeddingModelOption[];
  loading: boolean;
  degraded: boolean;
}

interface Loaded {
  models: EmbeddingModelOption[];
  degraded: boolean;
  settled: boolean;
}

const INITIAL: Loaded = { models: [], degraded: false, settled: false };

export function useEmbeddingModels(
  api: Api,
  onUnauthorized: () => void,
  enabled: boolean,
): EmbeddingModelsState {
  const [state, patch] = usePatchState<Loaded>(INITIAL);
  const canLoad = enabled && typeof api.listEmbeddingModels === 'function';

  useEffect(() => {
    if (!canLoad) return undefined;
    let active = true;
    patch({ settled: false });
    void api
      .listEmbeddingModels()
      .then((res) => {
        if (active) patch({ models: res.models, degraded: res.degraded === true, settled: true });
      })
      .catch((error: unknown) => {
        if (!active) return;
        if (isUnauthorized(error)) onUnauthorized();
        patch({ models: [], degraded: true, settled: true });
      });
    return () => {
      active = false;
    };
  }, [api, canLoad, onUnauthorized, patch]);

  return { models: state.models, degraded: state.degraded, loading: canLoad && !state.settled };
}
