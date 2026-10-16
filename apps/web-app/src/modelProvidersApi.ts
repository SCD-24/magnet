import { send, type ApiConfig } from './api';
import type { ModelProvider, ModelProviderStatus, ModelProvidersApi } from './modelProviderTypes';

function providerUrl(base: string, provider: ModelProvider): string {
  return `${base}/model-providers/${encodeURIComponent(provider)}`;
}

/**
 * Model provider connection calls against platform-api.
 * @param config - base URLs and token getter.
 * @returns the model provider client.
 */
export function modelProvidersApi(config: ApiConfig): ModelProvidersApi {
  const base = `${config.apiUrl}/v1`;
  const url = (provider: ModelProvider): string => providerUrl(base, provider);
  return {
    listModelProviders: () => {
      return send<{ providers: ModelProviderStatus[] }>(config, `${base}/model-providers`);
    },
    putProviderApiKey: (provider, apiKey) => {
      return send<ModelProviderStatus>(config, `${url(provider)}/api-key`, { apiKey }, 'PUT');
    },
    startProviderSubscription: (provider) => {
      return send<{ authorizeUrl: string }>(config, `${url(provider)}/subscription/start`, {});
    },
    completeProviderSubscription: (provider, code) => {
      const target = `${url(provider)}/subscription/complete`;
      return send<ModelProviderStatus>(config, target, { code });
    },
    disconnectProvider: (provider) => send<void>(config, url(provider), undefined, 'DELETE'),
  };
}
