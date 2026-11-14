import type { PutWebSearchApiKeyResponse } from '@magnet/api-contract';
import { send, type ApiConfig } from './api';
import { decisionsApi, type DecisionsApi } from './decisionsApi';
import type {
  ModelProvider,
  ModelProviderAuthMode,
  ModelProvidersApi,
  ModelProvidersList,
  ModelProviderStatus,
  WebSearchConnection,
} from './modelProviderTypes';

type PutKeyResult = ModelProviderStatus | PutWebSearchApiKeyResponse;

function providerUrl(base: string, provider: ModelProvider | WebSearchConnection): string {
  return `${base}/model-providers/${encodeURIComponent(provider)}`;
}

function connectionCalls(config: ApiConfig): Omit<ModelProvidersApi, keyof DecisionsApi> {
  const base = `${config.apiUrl}/v1`;
  const url = (provider: ModelProvider | WebSearchConnection): string =>
    providerUrl(base, provider);
  return {
    listModelProviders: () => {
      return send<ModelProvidersList>(config, `${base}/model-providers`);
    },
    putProviderApiKey: (provider, apiKey) => {
      return send<PutKeyResult>(config, `${url(provider)}/api-key`, { apiKey }, 'PUT');
    },
    startProviderSubscription: (provider) => {
      return send<{ authorizeUrl: string }>(config, `${url(provider)}/subscription/start`, {});
    },
    completeProviderSubscription: (provider, code) => {
      const target = `${url(provider)}/subscription/complete`;
      return send<ModelProviderStatus>(config, target, { code });
    },
    setAuthMode: (provider, authMode) => {
      const body = { authMode } satisfies { authMode: ModelProviderAuthMode };
      return send<ModelProviderStatus>(config, `${url(provider)}/auth-mode`, body, 'PUT');
    },
    disconnectProvider: (provider) => send<void>(config, url(provider), undefined, 'DELETE'),
  };
}

/**
 * Model provider connection calls against platform-api, with the decision routing calls.
 * @param config - base URLs and token getter.
 * @returns the model provider client.
 */
export function modelProvidersApi(config: ApiConfig): ModelProvidersApi {
  return { ...connectionCalls(config), ...decisionsApi(config) };
}
