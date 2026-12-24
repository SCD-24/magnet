import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ChannelsSettings } from './ChannelsSettings';

const BASE = {
  connected: false,
  authKind: null,
  keyHint: null,
  status: 'none',
  connectedAt: null,
  hasApiKey: false,
  hasSubscription: false,
  authMode: 'api_key',
  subscriptionAvailable: false,
};

function makeApi() {
  const connected = new Set<string>(['openai']);
  const list = () => ({
    providers: ['openai', 'openrouter'].map((provider) =>
      connected.has(provider)
        ? {
            ...BASE,
            provider,
            connected: true,
            authKind: 'api_key',
            status: 'active',
            hasApiKey: true,
          }
        : { ...BASE, provider },
    ),
  });
  return {
    listChannelIdentities: jest.fn().mockResolvedValue({ identities: [], nextPageToken: '' }),
    listModelProviders: jest.fn().mockImplementation(async () => list()),
    putProviderApiKey: jest.fn().mockImplementation(async (provider: string) => {
      connected.add(provider);
      return {};
    }),
    getModelRouting: jest
      .fn()
      .mockResolvedValue({ tiers: {}, decider: null, allow_stronger: false, version: 0 }),
    listDecisionProviders: jest.fn().mockResolvedValue({ providers: [] }),
    listDecisionModels: jest.fn().mockResolvedValue({ models: [] }),
    listModels: jest.fn().mockResolvedValue({ models: [] }),
    listEmbeddingModels: jest.fn().mockResolvedValue({ models: [] }),
    getRetrieval: jest.fn().mockResolvedValue({
      embedding: { embeddings: 'custom', provider: 'openai', model: 'my-own-embed', version: 1 },
      deploymentModel: null,
      effectiveModel: null,
      indexed: { memory: 0, history: 0, files: 0, skills: 0 },
      pending: 0,
      embedded: 0,
    }),
    getAgentBudgetDefault: jest.fn().mockResolvedValue({
      daily_usd_micros: null,
      monthly_usd_micros: null,
      version: 0,
      saved: false,
      deployment: { daily_usd_micros: 5_000_000, monthly_usd_micros: 50_000_000 },
    }),
  };
}

describe('ChannelsSettings search and memory', () => {
  it('lists a newly keyed provider in the embedding select and keeps the unsaved model', async () => {
    const api = makeApi();
    render(<ChannelsSettings api={api as never} stepUp={jest.fn()} onUnauthorized={jest.fn()} />);
    const model = await screen.findByRole('combobox', { name: 'Model' });
    fireEvent.change(model, { target: { value: 'unsaved-embed' } });
    const select = screen.getByRole('combobox', { name: 'Provider' });
    expect(within(select).queryByRole('option', { name: 'OpenRouter' })).toBeNull();

    const heading = screen.getByRole('heading', { name: 'OpenRouter' });
    const item = heading.closest('li') as HTMLElement;
    fireEvent.click(within(item).getByRole('button', { name: /^Add key/ }));
    fireEvent.change(within(item).getByLabelText('API key'), { target: { value: 'sk-or-1' } });
    fireEvent.click(within(item).getByRole('button', { name: 'Save key' }));

    await waitFor(() =>
      expect(api.putProviderApiKey).toHaveBeenCalledWith('openrouter', 'sk-or-1'),
    );
    expect(await within(select).findByRole('option', { name: 'OpenRouter' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Model' })).toBe(model);
    expect(model).toHaveValue('unsaved-embed');
  });
});
