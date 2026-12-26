import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  DecisionModels,
  DecisionProviders,
  ListModelsResponse,
  ModelRouting,
} from '@magnet/api-contract';
import { ApiError } from '../api';
import { ChannelsSettings } from './ChannelsSettings';
import { DecisionsSection } from './DecisionsSection';

const ROUTING = ModelRouting.parse({
  tiers: {
    fast: { provider: 'openai', model: 'gpt-mini', status: 'ok' },
    deep: { provider: 'anthropic', model: 'opus', status: 'provider_disconnected' },
  },
  decider: { source: 'typesafe', provider: 'typesafe', model: 'ts-1', status: 'ok' },
  allow_stronger: false,
  version: 3,
});
const CATALOG = ListModelsResponse.parse({
  models: [
    { provider: 'openai', model: 'gpt-mini', display_name: 'GPT Mini', default_for: [] },
    { provider: 'openrouter', model: 'llama', display_name: 'Llama', default_for: [] },
  ],
});
const TYPESAFE_MODEL = {
  source: 'typesafe',
  provider: 'typesafe',
  model: 'ts-1',
  display_name: 'TypeSafe 1',
};
const JEV_MODEL = {
  source: 'openrouter',
  provider: 'openrouter',
  model: 'jev',
  display_name: 'Jev',
};
const DECIDERS = DecisionModels.parse({ models: [TYPESAFE_MODEL, JEV_MODEL] });
const providers = (typesafe: boolean, openrouter = true) =>
  DecisionProviders.parse({
    providers: [
      { source: 'typesafe', connected: typesafe },
      { source: 'openrouter', connected: openrouter },
    ],
  });

function makeApi() {
  return {
    listModels: jest.fn().mockResolvedValue(CATALOG),
    getModelRouting: jest.fn().mockResolvedValue(ROUTING),
    putModelRouting: jest.fn().mockResolvedValue({ ...ROUTING, version: 4 }),
    listDecisionProviders: jest.fn().mockResolvedValue(providers(true)),
    listDecisionModels: jest.fn().mockResolvedValue(DECIDERS),
    putTypeSafeKey: jest.fn().mockResolvedValue({ source: 'typesafe', connected: true }),
    deleteTypeSafeKey: jest.fn().mockResolvedValue(undefined),
  };
}

async function setup(api = makeApi()) {
  render(<DecisionsSection api={api as never} onUnauthorized={jest.fn()} />);
  await screen.findByDisplayValue('GPT Mini');
  return api;
}

const field = (label: string): HTMLElement => screen.getByRole('combobox', { name: label });

function search(label: string, text: string): void {
  fireEvent.focus(field(label));
  fireEvent.change(field(label), { target: { value: text } });
}

function shown(label: string): string[] {
  return within(screen.getByRole('listbox', { name: label }))
    .queryAllByRole('option')
    .filter((option) => option.getAttribute('aria-disabled') !== 'true')
    .map((option) => option.firstElementChild?.textContent ?? '');
}

function offered(label: string): string[] {
  fireEvent.focus(field(label));
  const labels = shown(label);
  fireEvent.blur(field(label));
  return labels;
}

function pick(label: string, option: RegExp): void {
  fireEvent.focus(field(label));
  fireEvent.click(screen.getByRole('option', { name: option }));
}

function pickTier(tier: string, provider: RegExp, model: RegExp): void {
  pick(`${tier} provider`, provider);
  pick(`${tier} model`, model);
}

const TIERS = ['Fast tier', 'Balanced tier', 'Deep tier'];

describe('DecisionsSection pickers', () => {
  it('offers only the decision models and the connected-provider models', async () => {
    await setup();
    expect(offered('Decider')).toEqual([
      'None (use rule)',
      'TypeSafe 1 · TypeSafe',
      'Jev · OpenRouter',
    ]);
    for (const tier of TIERS) {
      expect(offered(`${tier} provider`)).toEqual(['Not set', 'OpenAI', 'OpenRouter']);
    }
    expect(offered('Fast tier model')).toEqual(['GPT Mini']);
    expect(field('Balanced tier model')).toBeDisabled();
  });

  it('warns in text, not colour only, when a tier or the decider is not ok', async () => {
    const api = makeApi();
    const decider = { ...ROUTING.decider, status: 'provider_disconnected' };
    api.getModelRouting.mockResolvedValue({ ...ROUTING, decider });
    await setup(api);
    expect(field('Deep tier provider')).toHaveAccessibleDescription(/Not connected/);
    expect(field('Decider')).toHaveAccessibleDescription(/Not connected/);
    expect(field('Fast tier provider')).not.toHaveAccessibleDescription(/Not connected/);
    expect(screen.getAllByText(/Not connected/)).toHaveLength(2);
  });

  it('explains allow_stronger next to its labelled toggle', async () => {
    await setup();
    const toggle = screen.getByRole('checkbox', { name: 'Allow stronger sub-agents' });
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAccessibleDescription(
      'A sub-agent may run on a pricier model than its parent.',
    );
  });
});

describe('DecisionsSection model search', () => {
  const saveButton = () => screen.getByRole('button', { name: 'Save decisions' });

  it('has no separate filter input, however long the catalogue is', async () => {
    const api = makeApi();
    const extra = Array.from({ length: 12 }, (_, i) => ({
      provider: 'openrouter',
      model: `vendor/m-${i}`,
      display_name: `Model ${i}`,
      default_for: [],
    }));
    api.listModels.mockResolvedValue({ models: [...CATALOG.models, ...extra] });
    await setup(api);
    pick('Balanced tier provider', /OpenRouter/);
    expect(offered('Balanced tier model')).toHaveLength(13);
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.queryByLabelText('Filter tier models')).toBeNull();
  });

  it('narrows only the field that is typed in', async () => {
    await setup();
    search('Balanced tier provider', 'router');
    expect(shown('Balanced tier provider')).toEqual(['OpenRouter']);
    expect(field('Fast tier provider')).toHaveValue('OpenAI');
    expect(field('Decider')).toHaveValue('TypeSafe 1 · TypeSafe');
    fireEvent.blur(field('Balanced tier provider'));
    for (const tier of TIERS) expect(offered(`${tier} provider`)).toHaveLength(3);
  });

  it.each([
    ['display name', 'typesafe 1'],
    ['provider', 'TYPESAFE'],
    ['model id', 'TS-1'],
  ])('matches a decider on its %s in any case', async (_, text) => {
    await setup();
    search('Decider', text);
    expect(shown('Decider')).toEqual(['TypeSafe 1 · TypeSafe']);
  });

  it('saves the search results picked by keyboard and by click', async () => {
    const api = await setup();
    search('Fast tier provider', 'router');
    fireEvent.keyDown(field('Fast tier provider'), { key: 'Enter' });
    search('Fast tier model', 'llama');
    fireEvent.keyDown(field('Fast tier model'), { key: 'Enter' });
    expect(field('Fast tier model')).toHaveValue('Llama');
    search('Decider', 'jev');
    fireEvent.click(screen.getByRole('option', { name: /Jev/ }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(api.putModelRouting).toHaveBeenCalledTimes(1));
    const body = api.putModelRouting.mock.calls[0][0];
    expect(body.tiers.fast).toEqual({ provider: 'openrouter', model: 'llama' });
    expect(body.decider).toEqual({ source: 'openrouter', provider: 'openrouter', model: 'jev' });
    await screen.findByText('Decision settings saved.');
  });

  it('clears a tier and the decider with their empty choices', async () => {
    const api = await setup();
    pick('Fast tier provider', /^Not set/);
    pick('Decider', /^None \(use rule\)/);
    fireEvent.click(saveButton());
    await waitFor(() => expect(api.putModelRouting).toHaveBeenCalledTimes(1));
    const body = api.putModelRouting.mock.calls[0][0];
    expect(body.tiers).toEqual({ deep: { provider: 'anthropic', model: 'opus' } });
    expect(body.decider).toBeNull();
    await screen.findByText('Decision settings saved.');
  });

  it.each(['blur', 'Escape'])('drops unpicked text on %s and never saves it', async (leave) => {
    const api = await setup();
    const typed = { 'Fast tier provider': 'router', 'Fast tier model': 'gpt m', Decider: 'jev' };
    for (const [label, text] of Object.entries(typed)) {
      const before = (field(label) as HTMLInputElement).value;
      search(label, text);
      expect(shown(label)).toHaveLength(1);
      if (leave === 'blur') fireEvent.blur(field(label));
      else fireEvent.keyDown(field(label), { key: 'Escape' });
      expect(field(label)).toHaveValue(before);
    }
    expect(saveButton()).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow stronger sub-agents' }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(api.putModelRouting).toHaveBeenCalledTimes(1));
    const sent = JSON.stringify(api.putModelRouting.mock.calls);
    for (const text of Object.values(typed)) expect(sent).not.toContain(text);
    await screen.findByText('Decision settings saved.');
  });

  it('keeps Enter in an open list from submitting, even with no match', async () => {
    await setup();
    for (const name of ['Decider', 'Fast tier provider', 'Fast tier model']) {
      search(name, 'zzzz');
      expect(fireEvent.keyDown(field(name), { key: 'Enter' })).toBe(false);
      fireEvent.blur(field(name));
    }
    search('Fast tier model', 'mini');
    expect(fireEvent.keyDown(field('Fast tier model'), { key: 'Enter' })).toBe(false);
  });

  it.each([
    ['o', 'OpenAI'],
    ['not set', 'Not set'],
  ])('starts a provider search for "%s" on %s', async (text, expected) => {
    await setup();
    search('Balanced tier provider', text);
    expect(shown('Balanced tier provider')[0]).toBe('Not set');
    fireEvent.keyDown(field('Balanced tier provider'), { key: 'Enter' });
    expect(field('Balanced tier provider')).toHaveValue(expected);
  });

  it('shows a saved provider that is gone, but does not let it be picked again', async () => {
    await setup();
    const provider = field('Deep tier provider');
    expect(provider).toHaveValue('Anthropic (not connected)');
    expect(field('Deep tier model')).toHaveValue('opus');
    pickTier('Deep tier', /OpenRouter/, /Llama/);
    fireEvent.focus(provider);
    const gone = screen.getByRole('option', { name: 'Anthropic (not connected)' });
    expect(gone).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(gone);
    fireEvent.keyDown(provider, { key: 'End' });
    fireEvent.keyDown(provider, { key: 'Enter' });
    expect(provider).toHaveValue('OpenRouter');
    expect(field('Deep tier model')).toHaveValue('Llama');
  });

  it.each(['Deep tier provider', 'Deep tier model'])(
    'opens %s with no active row when the saved choice is gone, so Enter changes nothing',
    async (name) => {
      await setup();
      const input = field(name);
      const before = (input as HTMLInputElement).value;
      fireEvent.focus(input);
      expect(input).toHaveAttribute('aria-expanded', 'true');
      expect(input).not.toHaveAttribute('aria-activedescendant');
      expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
      expect(input).toHaveValue(before);
      expect(saveButton()).toBeDisabled();
    },
  );

  it('puts the warning of a model that is gone on the Model field', async () => {
    const api = makeApi();
    const fast = { provider: 'openai', model: 'retired', status: 'model_unavailable' };
    api.getModelRouting.mockResolvedValue({ ...ROUTING, tiers: { fast, deep: fast } });
    render(<DecisionsSection api={api as never} onUnauthorized={jest.fn()} />);
    await waitFor(() => expect(offered('Fast tier provider')).toHaveLength(3));
    expect(field('Fast tier provider')).toHaveValue('OpenAI');
    expect(field('Fast tier model')).toHaveValue('retired (not connected)');
    expect(field('Fast tier model')).toHaveAccessibleDescription(/no longer offered/);
  });

  it.each([
    ['ArrowDown', 'Not set'],
    ['ArrowUp', 'OpenRouter'],
  ])('moves %s from no active row to "%s"', async (key, expected) => {
    await setup();
    const deep = field('Deep tier provider');
    fireEvent.focus(deep);
    fireEvent.keyDown(deep, { key });
    const row = document.getElementById(deep.getAttribute('aria-activedescendant') ?? '');
    expect(row?.firstElementChild).toHaveTextContent(expected);
    fireEvent.keyDown(deep, { key: 'Enter' });
    expect(deep).toHaveValue(expected);
  });

  it('disables every field while saving', async () => {
    const api = await setup();
    let finish: (value: unknown) => void = () => undefined;
    api.putModelRouting.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    pickTier('Fast tier', /OpenRouter/, /Llama/);
    fireEvent.click(saveButton());
    const labels = ['Decider', ...TIERS.map((tier) => `${tier} provider`), 'Fast tier model'];
    for (const label of labels) expect(field(label)).toBeDisabled();
    await act(async () => finish({ ...ROUTING, version: 4 }));
    for (const label of labels) expect(field(label)).toBeEnabled();
  });

  it('never saves a tier that has a provider but no model', async () => {
    const api = await setup();
    pick('Balanced tier provider', /OpenRouter/);
    expect(field('Balanced tier model')).toHaveAccessibleDescription(
      'Choose a model for this provider.',
    );
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow stronger sub-agents' }));
    expect(saveButton()).toBeDisabled();
    expect(saveButton()).toHaveAccessibleDescription(/Choose a model for every tier/);
    fireEvent.submit(saveButton().closest('form') as HTMLFormElement);
    expect(api.putModelRouting).not.toHaveBeenCalled();
    pick('Balanced tier model', /Llama/);
    expect(saveButton()).toBeEnabled();
  });
});

describe('DecisionsSection keys', () => {
  it('connects a TypeSafe key from a masked input and never echoes it', async () => {
    const api = makeApi();
    api.listDecisionProviders.mockResolvedValue(providers(false));
    await setup(api);
    expect(screen.queryByLabelText('TypeSafe API key')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Add key/ }));
    const input = screen.getByLabelText('TypeSafe API key');
    expect(input).toHaveAttribute('type', 'password');
    fireEvent.change(input, { target: { value: 'ts-secret-123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() => expect(api.putTypeSafeKey).toHaveBeenCalledWith('ts-secret-123'));
    expect(await screen.findByText('TypeSafe key saved.')).toBeInTheDocument();
    await waitFor(() => expect(input).not.toBeInTheDocument());
    expect(document.body.textContent).not.toContain('ts-secret-123');
  });

  it('shows a rejected key without echoing it', async () => {
    const api = makeApi();
    const rejected = new ApiError(400, 'validation', 'invalid_api_key');
    api.putTypeSafeKey.mockRejectedValue(rejected);
    await setup(api);
    fireEvent.click(screen.getByRole('button', { name: /^Replace key/ }));
    fireEvent.change(screen.getByLabelText('New TypeSafe API key'), { target: { value: 'bad-k' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('TypeSafe rejected that key');
    expect(screen.getByRole('alert')).not.toHaveTextContent('bad-k');
  });

  it('removing the TypeSafe key reloads and updates the decider list', async () => {
    const api = makeApi();
    await setup(api);
    api.listDecisionProviders.mockResolvedValue(providers(false));
    api.listDecisionModels.mockResolvedValue({ models: [JEV_MODEL] });
    fireEvent.click(screen.getByRole('button', { name: 'Remove TypeSafe key' }));
    const group = screen.getByRole('group', { name: 'Confirm removing the TypeSafe key' });
    fireEvent.click(within(group).getByRole('button', { name: 'Remove' }));
    await waitFor(() =>
      expect(offered('Decider')).toEqual(['None (use rule)', 'Jev · OpenRouter']),
    );
    expect(api.deleteTypeSafeKey).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Not connected')).toBeInTheDocument();
  });

  it('says the decider is not tied to OpenRouter and whether the key Jev needs is present', async () => {
    const api = makeApi();
    api.listDecisionProviders.mockResolvedValue(providers(true, false));
    await setup(api);
    expect(screen.getByText(/any provider connected in Model providers/)).toBeInTheDocument();
    expect(screen.getByText(/Google Gemini/)).toBeInTheDocument();
    expect(screen.getByText(/Jev through OpenRouter/)).toBeInTheDocument();
    expect(
      screen.getByText('OpenRouter (only needed for Jev) key: not connected'),
    ).toBeInTheDocument();
  });
});

describe('DecisionsSection with only Google Gemini connected', () => {
  const GEMINI_CATALOG = ListModelsResponse.parse({
    models: [
      {
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        display_name: 'gemini-4-hydrogen',
        default_for: [],
      },
      {
        provider: 'gemini',
        model: 'gemini-3.5-flash-lite',
        display_name: 'gemini-3.5-flash-lite',
        default_for: [],
      },
    ],
  });
  const GEMINI_DECIDER = {
    source: 'chat',
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    display_name: 'gemini-3.5-flash-lite',
  };

  function geminiOnlyApi() {
    const api = makeApi();
    api.listModels.mockResolvedValue(GEMINI_CATALOG);
    api.listDecisionProviders.mockResolvedValue(providers(false, false));
    api.listDecisionModels.mockResolvedValue(DecisionModels.parse({ models: [GEMINI_DECIDER] }));
    api.getModelRouting.mockResolvedValue(
      ModelRouting.parse({ tiers: {}, decider: null, allow_stronger: false, version: 1 }),
    );
    return api;
  }

  async function setupGemini(api = geminiOnlyApi()) {
    render(<DecisionsSection api={api as never} onUnauthorized={jest.fn()} />);
    await screen.findByRole('combobox', { name: 'Fast tier provider' });
    await waitFor(() => expect(offered('Fast tier provider')).toHaveLength(2));
    return api;
  }

  it('offers the Gemini models for every tier and for the decider', async () => {
    await setupGemini();
    for (const tier of TIERS) {
      expect(offered(`${tier} provider`)).toEqual(['Not set', 'Google Gemini']);
      pick(`${tier} provider`, /Gemini/);
      expect(offered(`${tier} model`)).toEqual(['gemini-4-hydrogen', 'gemini-3.5-flash-lite']);
    }
    expect(offered('Decider')).toEqual(['None (use rule)', 'gemini-3.5-flash-lite · Chat model']);
  });

  it('saves a Gemini tier and a Gemini decider', async () => {
    const api = await setupGemini();
    pickTier('Fast tier', /Gemini/, /flash-lite/);
    pick('Decider', /flash-lite/);
    fireEvent.click(screen.getByRole('button', { name: 'Save decisions' }));
    await waitFor(() => expect(api.putModelRouting).toHaveBeenCalledTimes(1));
    expect(api.putModelRouting).toHaveBeenCalledWith({
      tiers: { fast: { provider: 'gemini', model: 'gemini-3.5-flash-lite' } },
      decider: { source: 'chat', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
      allow_stronger: false,
      expected_version: 1,
    });
  });
});

describe('DecisionsSection save', () => {
  it('says in text why Save decisions is blocked, and drops the hint once something changes', async () => {
    await setup();
    const save = screen.getByRole('button', { name: 'Save decisions' });
    expect(save).toBeDisabled();
    expect(save).toHaveAccessibleDescription('Change a setting to save.');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow stronger sub-agents' }));
    expect(save).toBeEnabled();
    expect(save).not.toHaveAccessibleDescription();
    expect(screen.queryByText('Change a setting to save.')).toBeNull();
  });

  it('sends the edited routing with expected_version from the load', async () => {
    const api = await setup();
    pickTier('Balanced tier', /OpenRouter/, /Llama/);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow stronger sub-agents' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save decisions' }));
    await waitFor(() => expect(api.putModelRouting).toHaveBeenCalledTimes(1));
    expect(api.putModelRouting).toHaveBeenCalledWith({
      tiers: {
        fast: { provider: 'openai', model: 'gpt-mini' },
        balanced: { provider: 'openrouter', model: 'llama' },
        deep: { provider: 'anthropic', model: 'opus' },
      },
      decider: { source: 'typesafe', provider: 'typesafe', model: 'ts-1' },
      allow_stronger: true,
      expected_version: 3,
    });
    expect(await screen.findByText('Decision settings saved.')).toBeInTheDocument();
  });

  it('on 409 reloads the routing and asks the user to review and save again', async () => {
    const api = await setup();
    api.putModelRouting.mockRejectedValue(new ApiError(409, 'conflict', 'version_conflict'));
    api.getModelRouting.mockResolvedValue({ ...ROUTING, allow_stronger: true, version: 7 });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow stronger sub-agents' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save decisions' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/review them and save again/);
    expect(api.getModelRouting).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('checkbox', { name: 'Allow stronger sub-agents' })).toBeChecked();
  });

  it('shows the reloaded tiers after a 409 and saves the next choice on top of them', async () => {
    const api = await setup();
    api.putModelRouting.mockRejectedValueOnce(new ApiError(409, 'conflict', 'version_conflict'));
    const fast = { provider: 'openrouter', model: 'llama', status: 'ok' };
    api.getModelRouting.mockResolvedValue({ ...ROUTING, tiers: { fast }, version: 7 });
    pickTier('Balanced tier', /OpenRouter/, /Llama/);
    fireEvent.click(screen.getByRole('button', { name: 'Save decisions' }));
    await screen.findByRole('alert');
    expect(field('Fast tier provider')).toHaveValue('OpenRouter');
    expect(field('Fast tier model')).toHaveValue('Llama');
    expect(field('Balanced tier provider')).toHaveValue('Not set');
    expect(field('Balanced tier model')).toBeDisabled();
    pickTier('Deep tier', /OpenAI/, /GPT Mini/);
    fireEvent.click(screen.getByRole('button', { name: 'Save decisions' }));
    await waitFor(() => expect(api.putModelRouting).toHaveBeenCalledTimes(2));
    expect(api.putModelRouting.mock.calls[1][0]).toMatchObject({
      tiers: {
        fast: { provider: 'openrouter', model: 'llama' },
        deep: { provider: 'openai', model: 'gpt-mini' },
      },
      expected_version: 7,
    });
  });
});

describe('Decisions in Settings', () => {
  it('is its own section, outside an unchanged model-providers section', async () => {
    const api = {
      ...makeApi(),
      listChannelIdentities: jest.fn().mockResolvedValue({ identities: [], nextPageToken: '' }),
      listModelProviders: jest.fn().mockResolvedValue({ providers: [] }),
    };
    render(<ChannelsSettings api={api as never} stepUp={jest.fn()} onUnauthorized={jest.fn()} />);
    await screen.findByRole('combobox', { name: 'Fast tier provider' });
    const providersSection = document.getElementById('model-providers') as HTMLElement;
    const decisions = document.getElementById('decisions') as HTMLElement;
    expect(decisions).toHaveAccessibleName('Decisions');
    expect(providersSection.contains(decisions)).toBe(false);
    expect(within(providersSection).queryByText(/TypeSafe|Decider/)).toBeNull();
    expect(within(providersSection).getByRole('heading')).toHaveTextContent('Model providers');
    await act(async () => undefined);
  });
});
