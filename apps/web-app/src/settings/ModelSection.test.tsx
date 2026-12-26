import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ApiError, type Agent } from '../api';
import { readFixture } from '../test/contractFixtures';
import { ModelSection } from './ModelSection';
import {
  AGENT,
  ANTHROPIC,
  ANTHROPIC_LABEL,
  DEFAULT_LABEL,
  OPENAI,
  OPENAI_LABEL,
  STALE_TEXT,
  fixtureAgent,
  makeApi,
  pick,
  pickOption,
  reject,
  save,
  setup,
} from './modelSectionTestHelpers';

const DEGRADED_TEXT = 'Some models could not be loaded; showing a partial list.';
const UNAVAILABLE_TEXT =
  'That model is no longer available for your account. Choose another model.';
const NOT_LISTED_TEXT = /isn't in the current list, so runs for this agent may fail/;
const DEFAULT_CLAIM = /uses the platform default/;

describe('ModelSection list', () => {
  it('is a region named after the agent handle with a focusable section heading', () => {
    setup();
    const heading = screen.getByRole('heading', { name: 'Model for @triage-bot' });
    expect(screen.getByRole('region', { name: 'Model for @triage-bot' })).toBeInTheDocument();
    expect(heading).toHaveAttribute('tabindex', '-1');
    expect(heading).toHaveAttribute('data-panel-section', 'model');
    expect(screen.queryByRole('combobox', { name: 'Agent' })).not.toBeInTheDocument();
  });

  it('renders Provider and Model comboboxes and no select', async () => {
    setup();
    const provider = await screen.findByRole('combobox', { name: 'Provider' });
    expect(provider).toHaveAttribute('aria-describedby');
    expect(provider).toHaveValue(DEFAULT_LABEL);
    expect(screen.getByRole('combobox', { name: 'Model' })).toBeDisabled();
    fireEvent.focus(provider);
    const names = screen.getAllByRole('option').map((o) => o.textContent);
    expect(names).toEqual([DEFAULT_LABEL, 'Anthropic', 'OpenAI']);
    expect(document.querySelector('select')).toBeNull();
  });

  it('shows the degraded notice only for a degraded catalogue', async () => {
    const api = makeApi();
    const ok = readFixture('list-models.ok.json') as object;
    api.listModels.mockResolvedValue({ ...ok, degraded: true });
    setup(api);
    expect(await screen.findByText(DEGRADED_TEXT)).toBeInTheDocument();
  });

  it('shows no degraded notice for a complete catalogue', async () => {
    setup();
    await screen.findByRole('combobox', { name: 'Model' });
    expect(screen.queryByText(DEGRADED_TEXT)).not.toBeInTheDocument();
  });

  it('shows help and only the default option for an empty list', async () => {
    const api = makeApi();
    api.listModels.mockResolvedValue(readFixture('list-models.empty.json'));
    setup(api);
    expect(await screen.findByText(/No models are available right now/)).toBeInTheDocument();
    const select = screen.getByRole('combobox', { name: 'Provider' });
    fireEvent.focus(select);
    expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(1);
  });

  it('shows an alert on failure and Retry reloads', async () => {
    const api = makeApi();
    api.listModels.mockRejectedValueOnce(reject(503, 'list-models.503.json'));
    setup(api);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('combobox', { name: 'Model' });
    expect(api.listModels).toHaveBeenCalledTimes(2);
  });

  it('disables Save when the agent has no definition', async () => {
    setup(makeApi(), { ...AGENT, version: null });
    await pick(OPENAI);
    expect(screen.getByText(/no definition yet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save model' })).toBeDisabled();
  });
});

describe('ModelSection dirty state', () => {
  it('marks the form clean until the draft differs from the saved model', async () => {
    setup();
    const form = (await screen.findByRole('button', { name: 'Save model' })).closest('form');
    expect(form).toHaveAttribute('data-dirty', 'false');
    await pick(OPENAI);
    expect(form).toHaveAttribute('data-dirty', 'true');
    await pick('');
    expect(form).toHaveAttribute('data-dirty', 'false');
  });
});

describe('ModelSection direct save', () => {
  it('saves a pin on Save without a confirm step or acknowledge', async () => {
    const api = makeApi();
    api.setAgentModel.mockResolvedValue(readFixture('set-model.200.json'));
    setup(api);
    await pick(OPENAI);
    fireEvent.click(screen.getByRole('button', { name: 'Save model' }));
    expect(screen.queryByRole('button', { name: 'Confirm and save' })).not.toBeInTheDocument();
    expect(await screen.findByText('Model saved.')).toBeInTheDocument();
    expect(api.setAgentModel).toHaveBeenCalledWith(AGENT.id, readFixture('set-model.request.json'));
  });

  it('shows an inline message and keeps the previous model on model_not_available', async () => {
    const api = makeApi();
    api.setAgentModel.mockRejectedValue(reject(400, 'set-model.400-model-not-available.json'));
    setup(api);
    await pick(OPENAI);
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent(UNAVAILABLE_TEXT);
    const provider = screen.getByRole('combobox', { name: 'Provider' });
    expect(provider).toHaveValue(DEFAULT_LABEL);
    expect(provider).toHaveAttribute('aria-invalid', 'true');
    expect(provider).toHaveAccessibleDescription(new RegExp(UNAVAILABLE_TEXT));
  });

  it('never saves a provider without a model', async () => {
    const api = makeApi();
    setup(api);
    await pickOption('Provider', 'OpenAI');
    const model = screen.getByRole('combobox', { name: 'Model' });
    expect(model).toHaveAccessibleDescription(/Choose a model for this provider\./);
    const button = screen.getByRole('button', { name: 'Save model' });
    expect(button).toBeDisabled();
    fireEvent.submit(button.closest('form') as HTMLFormElement);
    expect(api.setAgentModel).not.toHaveBeenCalled();
  });
});

describe('ModelSection save', () => {
  it('unpins with empty strings', async () => {
    const api = makeApi();
    api.setAgentModel.mockResolvedValue(readFixture('unpin.200.json'));
    setup(api, { ...AGENT, version: 4, model_provider: 'openai', model_id: 'gpt-4o' });
    await pick('');
    save();
    expect(await screen.findByText('Model unpinned.')).toBeInTheDocument();
    expect(api.setAgentModel).toHaveBeenCalledWith(AGENT.id, readFixture('unpin.request.json'));
  });

  it('applies the agent of a 409 and shows the stale status', async () => {
    const api = makeApi();
    api.setAgentModel.mockRejectedValue(reject(409, 'set-model.409.json'));
    setup(api);
    const select = await pick(ANTHROPIC);
    save();
    expect(await screen.findByText(STALE_TEXT)).toHaveAttribute('role', 'status');
    expect(screen.getByRole('combobox', { name: 'Provider' })).toHaveValue('OpenAI');
    expect(select).toHaveValue(OPENAI_LABEL);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows a generic alert and keeps the draft on other errors', async () => {
    const api = makeApi();
    api.setAgentModel.mockRejectedValue(reject(404, 'set-model.404.json'));
    setup(api);
    const select = await pick(OPENAI);
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the model.');
    expect(select).toHaveValue(OPENAI_LABEL);
    expect(select).not.toHaveAttribute('aria-invalid', 'true');
  });
});

describe('ModelSection applied pins', () => {
  it('disables Save after a stale 409 and then uses the 409 version', async () => {
    const api = makeApi();
    api.setAgentModel.mockRejectedValueOnce(reject(409, 'set-model.409.json'));
    api.setAgentModel.mockResolvedValue(readFixture('set-model.200.json'));
    setup(api);
    await pick(ANTHROPIC);
    save();
    await screen.findByText(STALE_TEXT);
    expect(screen.getByRole('button', { name: 'Save model' })).toBeDisabled();
    await pick(ANTHROPIC);
    save();
    await waitFor(() => expect(api.setAgentModel).toHaveBeenCalledTimes(2));
    const stale = (readFixture('set-model.409.json') as { agent: Agent }).agent;
    expect(api.setAgentModel.mock.calls[1][1].expected_version).toBe(stale.version);
  });

  it('uses the returned version for the next save', async () => {
    const api = makeApi();
    api.setAgentModel.mockResolvedValue(readFixture('set-model.200.json'));
    setup(api);
    await pick(OPENAI);
    save();
    await screen.findByText('Model saved.');
    await pick(ANTHROPIC);
    save();
    await waitFor(() => expect(api.setAgentModel).toHaveBeenCalledTimes(2));
    const returned = fixtureAgent('set-model.200.json');
    expect(api.setAgentModel.mock.calls[1][1].expected_version).toBe(returned.version);
  });

  it('calls onUnauthorized on a 401 save', async () => {
    const api = makeApi();
    api.setAgentModel.mockRejectedValue(new ApiError(401, 'unauthorized', '', null));
    const { onUnauthorized } = setup(api);
    await pick(OPENAI);
    save();
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save model' })).toBeEnabled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('labels a pin missing from the catalogue as unavailable, and Enter keeps it', async () => {
    setup(makeApi(), { ...AGENT, model_provider: 'openai', model_id: 'retired-model' });
    const input = await screen.findByRole('combobox', { name: 'Model' });
    expect(screen.getByRole('combobox', { name: 'Provider' })).toHaveValue('OpenAI');
    expect(input).toHaveValue('retired-model (unavailable)');
    fireEvent.focus(input);
    const option = screen.getByRole('option', { name: /retired-model \(unavailable\)/ });
    expect(option).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input).toHaveValue('retired-model (unavailable)');
    expect(screen.getByRole('button', { name: 'Save model' })).toBeDisabled();
  });
});

describe('ModelSection help for unlisted pins', () => {
  const PINNED: Agent = { ...AGENT, model_provider: 'openai', model_id: 'retired-model' };

  it('does not claim the platform default for a pinned model missing from the list', async () => {
    setup(makeApi(), PINNED);
    expect(await screen.findByText(NOT_LISTED_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(DEFAULT_CLAIM)).not.toBeInTheDocument();
  });

  it('shows the same help with an empty catalogue', async () => {
    const api = makeApi();
    api.listModels.mockResolvedValue(readFixture('list-models.empty.json'));
    setup(api, PINNED);
    expect(await screen.findByText(NOT_LISTED_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(DEFAULT_CLAIM)).not.toBeInTheDocument();
  });

  it('keeps the platform-default text for an unpinned agent with an empty catalogue', async () => {
    const api = makeApi();
    api.listModels.mockResolvedValue(readFixture('list-models.empty.json'));
    setup(api);
    expect(await screen.findByText(DEFAULT_CLAIM)).toBeInTheDocument();
    expect(screen.queryByText(NOT_LISTED_TEXT)).not.toBeInTheDocument();
  });
});

describe('ModelSection onAgentChanged', () => {
  it('reports the saved pin after a 200', async () => {
    const api = makeApi();
    api.setAgentModel.mockResolvedValue(readFixture('set-model.200.json'));
    const { onAgentChanged } = setup(api);
    await pick(OPENAI);
    save();
    await screen.findByText('Model saved.');
    expect(onAgentChanged).toHaveBeenCalledWith(AGENT.id, fixtureAgent('set-model.200.json'));
  });

  it('reports the current pin after a 409', async () => {
    const api = makeApi();
    api.setAgentModel.mockRejectedValue(reject(409, 'set-model.409.json'));
    const { onAgentChanged } = setup(api);
    await pick(ANTHROPIC);
    save();
    await screen.findByText(STALE_TEXT);
    const stale = (readFixture('set-model.409.json') as { agent: Agent }).agent;
    expect(onAgentChanged).toHaveBeenCalledWith(AGENT.id, stale);
  });
});

describe('ModelSection refresh of the agent', () => {
  const NEWER: Agent = { ...AGENT, version: 5, model_provider: 'openai', model_id: 'gpt-4o' };

  function mount(api = makeApi()) {
    const props = { api: api as never, onUnauthorized: jest.fn() };
    const view = render(<ModelSection {...props} agent={AGENT} />);
    return {
      api,
      rerenderWith: (agent: Agent) => view.rerender(<ModelSection {...props} agent={agent} />),
    };
  }

  it('reseeds a clean picker when the agent arrives at a newer version', async () => {
    const { rerenderWith } = mount();
    const select = await screen.findByRole('combobox', { name: 'Model' });
    rerenderWith(NEWER);
    await waitFor(() => expect(select).toHaveValue(OPENAI_LABEL));
    expect(screen.getByRole('button', { name: 'Save model' })).toBeDisabled();
  });

  it('keeps unsaved edits on a refresh and reloads on the 409 of the next save', async () => {
    const api = makeApi();
    api.setAgentModel.mockRejectedValue(reject(409, 'set-model.409.json'));
    const { rerenderWith } = mount(api);
    const select = await pick(ANTHROPIC);
    rerenderWith(NEWER);
    expect(select).toHaveValue(ANTHROPIC_LABEL);
    save();
    expect(await screen.findByText(STALE_TEXT)).toBeInTheDocument();
    expect(select).toHaveValue(OPENAI_LABEL);
  });
});

describe('ModelSection with Gemini', () => {
  const catalog = (models: { provider: string; model: string }[]) => ({
    models: models.map((m) => ({ ...m, display_name: m.model, default_for: [] })),
  });

  it('lists and saves a Gemini model for a user whose only provider is Gemini', async () => {
    const api = makeApi();
    api.listModels.mockResolvedValue(catalog([{ provider: 'gemini', model: 'gemini-4-hydrogen' }]));
    api.setAgentModel.mockResolvedValue({
      ...AGENT,
      model_provider: 'gemini',
      model_id: 'gemini-4-hydrogen',
      version: (AGENT.version ?? 0) + 1,
    });
    setup(api);
    await pickOption('Provider', 'Google Gemini');
    await pickOption('Model', 'gemini-4-hydrogen');
    fireEvent.click(screen.getByRole('button', { name: 'Save model' }));
    await waitFor(() => expect(api.setAgentModel).toHaveBeenCalledTimes(1));
    expect(api.setAgentModel.mock.calls[0][1]).toMatchObject({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
    });
  });

  it('offers Gemini and Anthropic as providers when both are connected', async () => {
    const api = makeApi();
    api.listModels.mockResolvedValue(
      catalog([
        { provider: 'anthropic', model: 'claude-sonnet-4-5' },
        { provider: 'gemini', model: 'gemini-4-hydrogen' },
      ]),
    );
    setup(api);
    fireEvent.focus(await screen.findByRole('combobox', { name: 'Provider' }));
    expect(screen.getByRole('option', { name: 'Anthropic' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Google Gemini' })).toBeInTheDocument();
  });
});
