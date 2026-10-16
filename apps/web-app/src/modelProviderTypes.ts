/** Model vendor a user can connect. */
export type ModelProvider = 'anthropic' | 'openai' | 'openrouter';

/** One provider row as returned by GET /v1/model-providers. */
export interface ModelProviderStatus {
  provider: ModelProvider;
  connected: boolean;
  authKind: 'api_key' | 'subscription' | null;
  keyHint: string | null;
  status: 'active' | 'needs_reauth' | null;
  connectedAt: string | null;
  subscriptionAvailable: boolean;
}

/** Model provider connection calls. */
export interface ModelProvidersApi {
  listModelProviders(): Promise<{ providers: ModelProviderStatus[] }>;
  putProviderApiKey(provider: ModelProvider, apiKey: string): Promise<ModelProviderStatus>;
  startProviderSubscription(provider: ModelProvider): Promise<{ authorizeUrl: string }>;
  completeProviderSubscription(provider: ModelProvider, code: string): Promise<ModelProviderStatus>;
  disconnectProvider(provider: ModelProvider): Promise<void>;
}
