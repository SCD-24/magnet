import type {
  ModelProviderAuthMode as ContractAuthMode,
  PutWebSearchApiKeyResponse,
  WEB_SEARCH_CONNECTION,
  WebSearchListingField,
  WebSearchStatus as ContractWebSearchStatus,
} from '@magnet/api-contract';
import type { DecisionsApi } from './decisionsApi';

/** Model vendor a user can connect. */
export type ModelProvider = 'anthropic' | 'openai' | 'openrouter' | 'gemini';

/** Which stored credential serves a provider's calls. */
export type ModelProviderAuthMode = ContractAuthMode;

/** Connection name of the user's web search key; it takes an API key only. */
export type WebSearchConnection = typeof WEB_SEARCH_CONNECTION;

/** One provider row as returned by GET /v1/model-providers. */
export interface ModelProviderStatus {
  provider: ModelProvider;
  connected: boolean;
  authKind: 'api_key' | 'subscription' | null;
  keyHint: string | null;
  status: 'active' | 'needs_reauth' | null;
  connectedAt: string | null;
  /** An API key is stored for this provider. */
  hasApiKey: boolean;
  /** A subscription sign-in is stored for this provider. */
  hasSubscription: boolean;
  /** The credential in use; null when the provider has no connection. */
  authMode: ModelProviderAuthMode | null;
  subscriptionAvailable: boolean;
}

/**
 * Web search state as returned by GET /v1/model-providers (never the key itself): `available`
 * means the deployment can serve it (without it the Settings row is hidden), `connected` that the
 * user stored a key.
 */
export type WebSearchStatus = ContractWebSearchStatus;

/** Response of GET /v1/model-providers. */
export interface ModelProvidersList extends WebSearchListingField {
  providers: ModelProviderStatus[];
}

/** Model provider connection calls, with the decision routing calls they feed. */
export interface ModelProvidersApi extends DecisionsApi {
  listModelProviders(): Promise<ModelProvidersList>;
  /** Stores the key; the web search connection answers with its own row shape. */
  putProviderApiKey(
    provider: ModelProvider | WebSearchConnection,
    apiKey: string,
  ): Promise<ModelProviderStatus | PutWebSearchApiKeyResponse>;
  startProviderSubscription(provider: ModelProvider): Promise<{ authorizeUrl: string }>;
  completeProviderSubscription(provider: ModelProvider, code: string): Promise<ModelProviderStatus>;
  disconnectProvider(provider: ModelProvider | WebSearchConnection): Promise<void>;
  /** Picks which stored credential serves the provider; answers with its updated row. */
  setAuthMode(
    provider: ModelProvider,
    authMode: ModelProviderAuthMode,
  ): Promise<ModelProviderStatus>;
}
