import { act, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '../api';
import { RetrievalSection } from './RetrievalSection';
import type { RetrievalStatus } from './knowledgeApi';

const STATUS: RetrievalStatus = {
  embedding: { embeddings: 'off', version: 0 },
  deploymentModel: 'embed-small',
  effectiveModel: null,
  indexed: { memory: 3, history: 12, files: 4, skills: 2 },
  pending: 5,
  embedded: 0,
};

const PROVIDER = {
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

function setup(status: RetrievalStatus | null = STATUS, extra: Record<string, unknown> = {}) {
  const api = {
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
  render(<RetrievalSection api={api as never} onUnauthorized={jest.fn()} />);
  return api;
}

const radio = (name: RegExp) => screen.getByRole('radio', { name });
const save = () => screen.getByRole('button', { name: 'Save' });

describe('RetrievalSection', () => {
  it.each([
    ['the feature is off', () => setup(null)],
    [
      'the load fails',
      () => setup(STATUS, { getRetrieval: jest.fn().mockRejectedValue(new Error('x')) }),
    ],
    ['the harness has no method', () => setup(STATUS, { getRetrieval: undefined })],
  ])('renders nothing when %s', async (_name, open) => {
    open();
    await act(async () => undefined);
    expect(document.getElementById('search-memory')).toBeNull();
    expect(screen.queryByText('Search and memory')).toBeNull();
  });

  it('shows the section with Off selected for a user who never chose', async () => {
    setup();
    await screen.findByRole('heading', { name: 'Search and memory' });
    expect(document.getElementById('search-memory')).not.toBeNull();
    const radios = screen.getAllByRole('radio');
    expect(radios.map((r) => (r as HTMLInputElement).value)).toEqual(['off', 'default', 'custom']);
    expect(radio(/^Off \(keyword search only\)$/)).toBeChecked();
    expect(radio(/embed-small/)).not.toBeDisabled();
    expect(screen.getByRole('group', { name: 'Search by meaning' })).toBeInTheDocument();
    expect(screen.getByText(/Search by meaning is off until you turn it on/)).toBeInTheDocument();
  });

  it('disables the deployment choice when no model is set', async () => {
    setup({ ...STATUS, deploymentModel: null });
    await screen.findByRole('heading', { name: 'Search and memory' });
    expect(radio(/none set/)).toBeDisabled();
    expect(radio(/none set/)).toHaveAccessibleDescription(
      'This deployment has no embedding model. Choose "My own model" to turn on search by meaning.',
    );
  });

  it('gives no hint on the deployment choice when a model is set', async () => {
    setup();
    await screen.findByRole('heading', { name: 'Search and memory' });
    expect(screen.queryByText(/has no embedding model/)).toBeNull();
  });

  it('saves the deployment choice with the loaded version', async () => {
    const api = setup({ ...STATUS, embedding: { embeddings: 'off', version: 4 } });
    fireEvent.click(await screen.findByRole('radio', { name: /embed-small/ }));
    fireEvent.click(save());
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(api.putRetrieval).toHaveBeenCalledWith({ embeddings: 'default' }, 4);
  });

  it('needs a provider and a model before saving an own model', async () => {
    const api = setup();
    fireEvent.click(await screen.findByRole('radio', { name: 'My own model' }));
    expect(save()).toBeDisabled();
    expect(save()).toHaveAccessibleDescription('Enter a provider and a model to save.');
    const provider = await screen.findByRole('combobox', { name: 'Provider' });
    const model = screen.getByRole('combobox', { name: 'Model' });
    expect(model).toBeDisabled();
    expect(screen.queryByRole('option', { name: 'anthropic' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'gemini' })).toBeNull();
    fireEvent.change(provider, { target: { value: 'openai' } });
    expect(model).toBeEnabled();
    expect(save()).toBeDisabled();
    fireEvent.change(model, { target: { value: ' e1 ' } });
    expect(save()).toBeEnabled();
    expect(screen.queryByText('Enter a provider and a model to save.')).toBeNull();
    fireEvent.click(save());
    await screen.findByText('Saved.');
    expect(api.putRetrieval).toHaveBeenCalledWith(
      { embeddings: 'custom', provider: 'openai', model: 'e1' },
      0,
    );
  });

  it('picks a live embedding model from the searchable combobox and resets on provider change', async () => {
    const api = setup();
    fireEvent.click(await screen.findByRole('radio', { name: 'My own model' }));
    const provider = await screen.findByRole('combobox', { name: 'Provider' });
    fireEvent.change(provider, { target: { value: 'openai' } });
    const model = screen.getByRole('combobox', { name: 'Model' });
    fireEvent.focus(model);
    expect(
      await screen.findByRole('option', { name: /text-embedding-3-small/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Qwen3/ })).toBeNull();

    fireEvent.change(model, { target: { value: 'large' } });
    fireEvent.keyDown(model, { key: 'Enter' });
    expect(model).toHaveValue('text-embedding-3-large');

    fireEvent.change(provider, { target: { value: 'openrouter' } });
    expect(model).toHaveValue('');
    fireEvent.focus(model);
    const qwen = await screen.findByRole('option', { name: /Qwen3 Embedding 8B/ });
    fireEvent.click(qwen);
    expect(model).toHaveValue('qwen/qwen3-embedding-8b');
    fireEvent.click(save());
    await screen.findByText('Saved.');
    expect(api.putRetrieval).toHaveBeenCalledWith(
      { embeddings: 'custom', provider: 'openrouter', model: 'qwen/qwen3-embedding-8b' },
      0,
    );
  });

  it('falls back to common models when the live catalog fails and hints when no API-key provider is connected', async () => {
    setup(STATUS, {
      listEmbeddingModels: jest.fn().mockRejectedValue(new Error('down')),
      listModelProviders: jest.fn().mockResolvedValue({
        providers: [
          { ...PROVIDER, provider: 'openai', authKind: 'subscription', hasApiKey: false },
          { ...PROVIDER, provider: 'anthropic' },
        ],
      }),
    });
    fireEvent.click(await screen.findByRole('radio', { name: 'My own model' }));
    expect(
      await screen.findByText(/Embeddings require an API key on OpenAI, OpenRouter, or Gemini/),
    ).toBeInTheDocument();
  });

  it('falls back to common models when the live catalog returns degraded empty', async () => {
    setup(STATUS, {
      listEmbeddingModels: jest.fn().mockResolvedValue({ models: [], degraded: true }),
    });
    fireEvent.click(await screen.findByRole('radio', { name: 'My own model' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Provider' }), {
      target: { value: 'openai' },
    });
    const model = screen.getByRole('combobox', { name: 'Model' });
    fireEvent.focus(model);
    expect(
      await screen.findByRole('option', { name: /text-embedding-3-small/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Showing common models — live provider list unavailable.'),
    ).toBeInTheDocument();
  });

  it('reloads and says so when the setting changed elsewhere', async () => {
    const newer = { ...STATUS, embedding: { embeddings: 'default' as const, version: 2 } };
    const getRetrieval = jest.fn().mockResolvedValueOnce(STATUS).mockResolvedValue(newer);
    const putRetrieval = jest
      .fn()
      .mockRejectedValue(new ApiError(409, 'conflict', 'version_conflict'));
    setup(STATUS, { getRetrieval, putRetrieval });
    fireEvent.click(await screen.findByRole('radio', { name: 'My own model' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Provider' }), {
      target: { value: 'openai' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: 'Model' }), { target: { value: 'e1' } });
    fireEvent.click(save());
    expect(
      await screen.findByText('This setting changed elsewhere. Check it and save again.'),
    ).toBeInTheDocument();
    expect(getRetrieval).toHaveBeenCalledTimes(2);
    expect(await screen.findByRole('radio', { name: /embed-small/ })).toBeChecked();
  });

  it('states the index counts and, with a model in use, what is searchable by meaning', async () => {
    setup({ ...STATUS, effectiveModel: 'embed-small', embedded: 20 });
    expect(
      await screen.findByText(/Indexed: 3 memory, 12 history, 4 files, 2 skills\./),
    ).toHaveTextContent('5 waiting. 20 of 25 searchable by meaning.');
  });

  it('leaves out the searchable count while no model is in use', async () => {
    setup();
    const line = await screen.findByText(/Indexed: 3 memory/);
    expect(line).toHaveTextContent('5 waiting.');
    expect(line).not.toHaveTextContent('searchable by meaning');
  });
});
