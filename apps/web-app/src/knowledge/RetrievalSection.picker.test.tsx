import { act, fireEvent, screen, within } from '@testing-library/react';
import { STATUS, setup } from './retrievalTestKit';

describe('RetrievalSection model picker', () => {
  describe('typing in the model field', () => {
    async function openOpenAi() {
      const api = setup();
      fireEvent.click(await screen.findByRole('radio', { name: 'My own model' }));
      fireEvent.change(await screen.findByRole('combobox', { name: 'Provider' }), {
        target: { value: 'openai' },
      });
      const model = screen.getByRole('combobox', { name: 'Model' });
      fireEvent.focus(model);
      await screen.findByRole('option', { name: /text-embedding-3-small/ });
      return { api, model };
    }

    it('keeps the typed ID when Enter is pressed without choosing a row', async () => {
      const { model } = await openOpenAi();
      fireEvent.change(model, { target: { value: 'text-embedding-3' } });
      expect(model).not.toHaveAttribute('aria-activedescendant');
      fireEvent.keyDown(model, { key: 'Enter' });
      expect(model).toHaveValue('text-embedding-3');
      expect(model).toHaveAttribute('aria-expanded', 'false');
    });

    it('starts on the row whose ID equals the typed text, ignoring case', async () => {
      const models = ['acme/embed-3-small', 'acme/embed-3'].map((model) => ({
        provider: 'openrouter',
        model,
        display_name: model,
      }));
      setup(STATUS, { listEmbeddingModels: jest.fn().mockResolvedValue({ models }) });
      fireEvent.click(await screen.findByRole('radio', { name: 'My own model' }));
      fireEvent.change(await screen.findByRole('combobox', { name: 'Provider' }), {
        target: { value: 'openrouter' },
      });
      const model = screen.getByRole('combobox', { name: 'Model' });
      fireEvent.focus(model);
      await screen.findByRole('option', { name: /embed-3-small/ });
      fireEvent.change(model, { target: { value: 'ACME/embed-3' } });
      expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(2);
      expect(model).toHaveAttribute('aria-activedescendant', 'search-memory-model-option-1');
      fireEvent.keyDown(model, { key: 'Enter' });
      expect(model).toHaveValue('acme/embed-3');
    });

    it('moves to the first row on ArrowDown after typing', async () => {
      const { model } = await openOpenAi();
      fireEvent.change(model, { target: { value: 'text-embedding-3' } });
      fireEvent.keyDown(model, { key: 'ArrowDown' });
      expect(model).toHaveAttribute('aria-activedescendant', 'search-memory-model-option-0');
    });

    it('scrolls the active row into view', async () => {
      const proto = HTMLElement.prototype as { scrollIntoView?: unknown };
      const original = proto.scrollIntoView;
      const scrollIntoView = jest.fn();
      proto.scrollIntoView = scrollIntoView;
      try {
        const { model } = await openOpenAi();
        fireEvent.keyDown(model, { key: 'ArrowDown' });
        expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest' });
      } finally {
        proto.scrollIntoView = original;
      }
    });

    it('leaves Home and End to the text field', async () => {
      const { model } = await openOpenAi();
      fireEvent.keyDown(model, { key: 'ArrowDown' });
      const active = model.getAttribute('aria-activedescendant');
      fireEvent.keyDown(model, { key: 'End' });
      fireEvent.keyDown(model, { key: 'Home' });
      expect(model).toHaveAttribute('aria-activedescendant', active);
    });

    it('shows the price per million tokens', async () => {
      const api = setup();
      fireEvent.click(await screen.findByRole('radio', { name: 'My own model' }));
      fireEvent.change(await screen.findByRole('combobox', { name: 'Provider' }), {
        target: { value: 'openrouter' },
      });
      fireEvent.focus(screen.getByRole('combobox', { name: 'Model' }));
      expect(
        await screen.findByRole('option', { name: /\$0\.01 per 1M tokens/ }),
      ).toBeInTheDocument();
      expect(api.listEmbeddingModels).toHaveBeenCalledTimes(1);
    });
  });

  it('does not flash the fallback note while the catalog is loading', async () => {
    let release: (value: unknown) => void = () => undefined;
    setup(
      {
        ...STATUS,
        embedding: { embeddings: 'custom', provider: 'openai', model: '', version: 1 },
      },
      {
        listEmbeddingModels: jest
          .fn()
          .mockReturnValue(new Promise((resolve) => (release = resolve))),
      },
    );
    await screen.findByRole('combobox', { name: 'Model' });
    expect(screen.queryByText(/Showing common models/)).toBeNull();
    expect(screen.getByText('Loading models…')).toBeInTheDocument();
    await act(async () => release({ models: [] }));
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
});
