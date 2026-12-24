import { act, fireEvent, screen, within } from '@testing-library/react';
import { ApiError } from '../api';
import { PROVIDER, STATUS, buildApi, renderSection, setup } from './retrievalTestKit';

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
    expect(screen.queryByRole('combobox', { name: 'Model' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Anthropic' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Google Gemini' })).toBeNull();
    expect(screen.getByRole('option', { name: 'OpenAI' })).toHaveValue('openai');
    fireEvent.change(provider, { target: { value: 'openai' } });
    const model = screen.getByRole('combobox', { name: 'Model' });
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
    fireEvent.keyDown(model, { key: 'ArrowDown' });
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
    const hint = await screen.findByText(
      /Embeddings need an API key\. Your OpenAI connection uses/,
    );
    expect(hint).toHaveTextContent(
      'Embeddings need an API key. Your OpenAI connection uses a subscription. Add an API key in Model providers.',
    );
    expect(within(hint).getByRole('link', { name: 'Model providers' })).toHaveAttribute(
      'href',
      '/settings/account#model-providers',
    );
    expect(screen.queryByRole('combobox', { name: 'Model' })).toBeNull();
  });

  it('names every embedding provider when none is connected', async () => {
    setup(STATUS, {
      listModelProviders: jest.fn().mockResolvedValue({
        providers: [{ ...PROVIDER, provider: 'anthropic' }],
      }),
    });
    fireEvent.click(await screen.findByRole('radio', { name: 'My own model' }));
    expect(
      await screen.findByText(
        /No provider is ready\. Add an API key for OpenAI, OpenRouter or Google Gemini in/,
      ),
    ).toBeInTheDocument();
  });

  it('says so when the providers cannot be loaded', async () => {
    setup(STATUS, { listModelProviders: jest.fn().mockRejectedValue(new Error('down')) });
    fireEvent.click(await screen.findByRole('radio', { name: 'My own model' }));
    expect(
      await screen.findByText('Could not load your providers. Try again later.'),
    ).toBeInTheDocument();
  });

  it('flags a saved provider that is no longer connected with an API key', async () => {
    setup({
      ...STATUS,
      embedding: {
        embeddings: 'custom',
        provider: 'gemini',
        model: 'gemini-embedding-001',
        version: 3,
      },
    });
    const provider = await screen.findByRole('combobox', { name: 'Provider' });
    await screen.findByText(/Google Gemini is not connected with an API key/);
    expect(provider).toHaveAttribute('aria-invalid', 'true');
    expect(provider).toHaveAttribute('aria-describedby', 'search-memory-provider-hint');
    expect(document.getElementById('search-memory-provider-hint')).toHaveTextContent(
      'Google Gemini is not connected with an API key. Add one in Model providers, or choose another provider.',
    );
    expect(screen.getByRole('combobox', { name: 'Model' })).toBeDisabled();
    expect(screen.queryByText(/Showing common models/)).toBeNull();
    expect(save()).toBeDisabled();
    expect(save()).toHaveAccessibleDescription('Choose a connected provider to save.');
    fireEvent.change(provider, { target: { value: 'openai' } });
    expect(provider).not.toHaveAttribute('aria-invalid');
    expect(screen.getByRole('combobox', { name: 'Model' })).toBeEnabled();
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

  describe('a saved own model', () => {
    const SAVED: typeof STATUS = {
      ...STATUS,
      embedding: { embeddings: 'custom', provider: 'openai', model: 'my-own-embed', version: 2 },
    };
    const only = (...names: string[]) =>
      jest.fn().mockResolvedValue({
        providers: names.map((provider) => ({ ...PROVIDER, provider })),
      });

    it('refreshes the providers when a key is added, keeping the model draft and the form', async () => {
      const api = buildApi(SAVED, { listModelProviders: only('openai') });
      const view = renderSection(api);
      const model = await screen.findByRole('combobox', { name: 'Model' });
      fireEvent.change(model, { target: { value: 'my-other-embed' } });
      const provider = screen.getByRole('combobox', { name: 'Provider' });
      expect(within(provider).queryByRole('option', { name: 'OpenRouter' })).toBeNull();
      api.listModelProviders.mockResolvedValue({
        providers: ['openai', 'openrouter'].map((name) => ({ ...PROVIDER, provider: name })),
      });
      view.setRev(1);
      expect(
        await within(provider).findByRole('option', { name: 'OpenRouter' }),
      ).toBeInTheDocument();
      expect(api.listModelProviders).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('combobox', { name: 'Model' })).toBe(model);
      expect(model).toHaveValue('my-other-embed');
    });

    it('does not reload the providers when the revision is unchanged', async () => {
      const api = buildApi(SAVED, { listModelProviders: only('openai') });
      const view = renderSection(api);
      await screen.findByRole('combobox', { name: 'Model' });
      view.setRev(0);
      await act(async () => undefined);
      expect(api.listModelProviders).toHaveBeenCalledTimes(1);
    });

    it('keeps the saved model when Enter is pressed on a freshly opened list', async () => {
      setup(SAVED);
      const model = await screen.findByRole('combobox', { name: 'Model' });
      await screen.findByRole('option', { name: 'OpenAI' });
      fireEvent.focus(model);
      await screen.findByRole('option', { name: /text-embedding-3-small/ });
      expect(model).not.toHaveAttribute('aria-activedescendant');
      fireEvent.keyDown(model, { key: 'Enter' });
      expect(model).toHaveValue('my-own-embed');
      expect(model).toHaveAttribute('aria-expanded', 'false');
    });

    it('starts on the saved model when it is in the list', async () => {
      setup({
        ...SAVED,
        embedding: { ...SAVED.embedding, model: 'text-embedding-3-large' },
      });
      const model = await screen.findByRole('combobox', { name: 'Model' });
      fireEvent.focus(model);
      await screen.findByRole('option', { name: /text-embedding-3-small/ });
      expect(model).toHaveAttribute('aria-activedescendant', 'search-memory-model-option-1');
    });

    it('shows the saved provider, hides the model and blocks Save while providers load', async () => {
      let release: (value: unknown) => void = () => undefined;
      const pending = new Promise((resolve) => (release = resolve));
      setup(SAVED, { listModelProviders: jest.fn().mockReturnValue(pending) });
      const provider = await screen.findByRole('combobox', { name: 'Provider' });
      expect(provider).toHaveValue('openai');
      expect(provider).toHaveDisplayValue('OpenAI');
      expect(screen.queryByRole('combobox', { name: 'Model' })).toBeNull();
      expect(save()).toBeDisabled();
      await act(async () => release({ providers: [{ ...PROVIDER, provider: 'openai' }] }));
      expect(await screen.findByRole('combobox', { name: 'Model' })).toHaveValue('my-own-embed');
      expect(save()).toBeEnabled();
    });

    it('shows the saved provider and blocks Save when the providers fail to load', async () => {
      setup(SAVED, { listModelProviders: jest.fn().mockRejectedValue(new Error('down')) });
      await screen.findByText('Could not load your providers. Try again later.');
      expect(screen.getByRole('combobox', { name: 'Provider' })).toHaveDisplayValue('OpenAI');
      expect(screen.queryByRole('combobox', { name: 'Model' })).toBeNull();
      expect(save()).toBeDisabled();
    });
  });

  describe('the Model providers link', () => {
    const NONE = {
      listModelProviders: jest.fn().mockResolvedValue({
        providers: [{ ...PROVIDER, provider: 'anthropic' }],
      }),
    };

    function mountTargets() {
      const target = document.createElement('section');
      target.id = 'model-providers';
      const heading = document.createElement('h3');
      heading.id = 'providers-heading';
      heading.tabIndex = -1;
      target.append(heading);
      document.body.append(target);
      const scrollIntoView = jest.fn();
      Object.defineProperty(target, 'scrollIntoView', { value: scrollIntoView });
      return { target, heading, scrollIntoView };
    }

    it('scrolls to the section and focuses its heading without changing the address', async () => {
      const { target, heading, scrollIntoView } = mountTargets();
      try {
        setup(STATUS, NONE);
        fireEvent.click(await screen.findByRole('radio', { name: 'My own model' }));
        const link = await screen.findByRole('link', { name: 'Model providers' });
        expect(link).toHaveAttribute('href', '/settings/account#model-providers');
        const before = window.location.href;
        expect(fireEvent.click(link)).toBe(false);
        expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
        expect(heading).toHaveFocus();
        expect(window.location.href).toBe(before);
      } finally {
        target.remove();
      }
    });

    it('leaves modified clicks to the browser', async () => {
      const { target, heading, scrollIntoView } = mountTargets();
      try {
        setup(STATUS, NONE);
        fireEvent.click(await screen.findByRole('radio', { name: 'My own model' }));
        const link = await screen.findByRole('link', { name: 'Model providers' });
        expect(fireEvent.click(link, { ctrlKey: true })).toBe(true);
        expect(scrollIntoView).not.toHaveBeenCalled();
        expect(heading).not.toHaveFocus();
      } finally {
        target.remove();
      }
    });
  });
});
