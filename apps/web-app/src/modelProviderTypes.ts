import type {
  ModelProviderAuthMode as ContractAuthMode,
  PutWebSearchApiKeyResponse,
  WEB_SEARCH_CONNECTION,
  WebSearchListingField,
  WebSearchStatus as ContractWebSearchStatus,
} from '@magnet/api-contract';
import type { DecisionsApi } from './decisionsApi';

export type ModelProvider = 'anthropic' | 'openai' | 'openrouter' | 'gemini';

export type ModelProviderAuthMode = ContractAuthMode;

export type WebSearchConnection = typeof WEB_SEARCH_CONNECTION;

export interface ModelProviderStatus {
  provider: ModelProvider;
  connected: boolean;
  authKind: 'api_key' | 'subscription' | null;
  keyHint: string | null;
  status: 'active' | 'needs_reauth' | null;
  connectedAt: string | null;
  hasApiKey: boolean;
  hasSubscription: boolean;
  authMode: ModelProviderAuthMode | null;
  subscriptionAvailable: boolean;
}

export type WebSearchStatus = ContractWebSearchStatus;

export interface ModelProvidersList extends WebSearchListingField {
  providers: ModelProviderStatus[];
}

export interface ModelProvidersApi extends DecisionsApi {
  listModelProviders(): Promise<ModelProvidersList>;
  putProviderApiKey(
    provider: ModelProvider | WebSearchConnection,
    apiKey: string,
  ): Promise<ModelProviderStatus | PutWebSearchApiKeyResponse>;
  startProviderSubscription(provider: ModelProvider): Promise<{ authorizeUrl: string }>;
  completeProviderSubscription(provider: ModelProvider, code: string): Promise<ModelProviderStatus>;
  disconnectProvider(provider: ModelProvider | WebSearchConnection): Promise<void>;
  setAuthMode(
    provider: ModelProvider,
    authMode: ModelProviderAuthMode,
  ): Promise<ModelProviderStatus>;
}
