import { render } from '@testing-library/react';
import { RetrievalSection } from './RetrievalSection';
import type { RetrievalStatus } from './knowledgeApi';

export const STATUS: RetrievalStatus = {
  embedding: { embeddings: 'off', version: 0 },
  deploymentModel: 'embed-small',
  effectiveModel: null,
  indexed: { memory: 3, history: 12, files: 4, skills: 2 },
  pending: 5,
  embedded: 0,
};

export const PROVIDER = {
  connected: true,
  authKind: 'api_key',
  keyHint: null,
  status: 'active',
  connectedAt: null,
  hasApiKey: true,
  hasSubscription: false,
  authMode: 'api_key',
  subscriptionAvailable: false,
};

export function buildApi(
  status: RetrievalStatus | null = STATUS,
  extra: Record<string, unknown> = {},
) {
  return {
    getRetrieval: jest.fn().mockResolvedValue(status),
    putRetrieval: jest.fn().mockResolvedValue(status),
    listEmbeddingModels: jest.fn().mockResolvedValue({
      models: [
        {
          provider: 'openai',
          model: 'text-embedding-3-small',
          display_name: 'text-embedding-3-small',
          context_length: 8191,
        },
        {
          provider: 'openai',
          model: 'text-embedding-3-large',
          display_name: 'text-embedding-3-large',
          context_length: 8191,
        },
        {
          provider: 'openrouter',
          model: 'qwen/qwen3-embedding-8b',
          display_name: 'Qwen3 Embedding 8B',
          context_length: 32768,
          pricing: { input_per_million: 0.01, output_per_million: 0 },
        },
      ],
    }),
    listModelProviders: jest.fn().mockResolvedValue({
      providers: [
        { ...PROVIDER, provider: 'openai' },
        { ...PROVIDER, provider: 'openrouter' },
        { ...PROVIDER, provider: 'anthropic' },
        { ...PROVIDER, provider: 'gemini', authKind: 'subscription', hasApiKey: false },
      ],
    }),
    ...extra,
  };
}

export type SectionApi = ReturnType<typeof buildApi>;

const onUnauthorized = jest.fn();

function section(api: SectionApi, providersRev: number) {
  return <RetrievalSection api={api as never} {...{ onUnauthorized, providersRev }} />;
}

export function renderSection(api: SectionApi, providersRev = 0) {
  const view = render(section(api, providersRev));
  return { ...view, setRev: (rev: number) => view.rerender(section(api, rev)) };
}

export function setup(
  status: RetrievalStatus | null = STATUS,
  extra: Record<string, unknown> = {},
) {
  const api = buildApi(status, extra);
  renderSection(api);
  return api;
}
