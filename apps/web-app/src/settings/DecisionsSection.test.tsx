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
  await screen.findAllByText('GPT Mini · openai');
  return api;
}

function offered(label: string): string[] {
  const select = screen.getByLabelText(label) as HTMLSelectElement;
  return Array.from(select.options)
    .filter((option) => !option.disabled)
    .map((option) => option.textContent ?? '');
}

describe('DecisionsSection pickers', () => {
  it('offers only the decision models and the connected-provider models', async () => {
    await setup();
    expect(offered('Decider')).toEqual([
      'None (use rule)',
      'TypeSafe 1 · TypeSafe',
      'Jev · OpenRouter',
    ]);
    for (const tier of ['Fast tier', 'Balanced tier', 'Deep tier']) {
      expect(offered(tier)).toEqual(['Not set', 'GPT Mini · openai', 'Llama · openrouter']);
    }
  });

  it('warns in text, not colour only, when a tier or the decider is not ok', async () => {
    const api = makeApi();
    const decider = { ...ROUTING.decider, status: 'provider_disconnected' };
    api.getModelRouting.mockResolvedValue({ ...ROUTING, decider });
    await setup(api);
    const deep = screen.getByLabelText('Deep tier');
    expect(deep).toHaveAccessibleDescription(/Not connected/);
    expect(screen.getByLabelText('Decider')).toHaveAccessibleDescription(/Not connected/);
    expect(screen.getByLabelText('Fast tier')).not.toHaveAccessibleDescription(/Not connected/);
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

  it('offers the Gemini models for every tier and for the decider', async () => {
    render(<DecisionsSection api={geminiOnlyApi() as never} onUnauthorized={jest.fn()} />);
    await screen.findAllByText('gemini-4-hydrogen · gemini');
    for (const tier of ['Fast tier', 'Balanced tier', 'Deep tier']) {
      expect(offered(tier)).toEqual([
        'Not set',
        'gemini-4-hydrogen · gemini',
        'gemini-3.5-flash-lite · gemini',
      ]);
    }
    expect(offered('Decider')).toEqual(['None (use rule)', 'gemini-3.5-flash-lite · Chat model']);
  });

  it('saves a Gemini tier and a Gemini decider', async () => {
    const api = geminiOnlyApi();
    render(<DecisionsSection api={api as never} onUnauthorized={jest.fn()} />);
    await screen.findAllByText('gemini-4-hydrogen · gemini');
    fireEvent.change(screen.getByLabelText('Fast tier'), {
      target: { value: JSON.stringify(['gemini', 'gemini-3.5-flash-lite']) },
    });
    fireEvent.change(screen.getByLabelText('Decider'), {
      target: { value: JSON.stringify(['chat', 'gemini', 'gemini-3.5-flash-lite']) },
    });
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
    fireEvent.change(screen.getByLabelText('Balanced tier'), {
      target: { value: JSON.stringify(['openrouter', 'llama']) },
    });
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
});

describe('Decisions in Settings', () => {
  it('is its own section, outside an unchanged model-providers section', async () => {
    const api = {
      ...makeApi(),
      listChannelIdentities: jest.fn().mockResolvedValue({ identities: [], nextPageToken: '' }),
      listModelProviders: jest.fn().mockResolvedValue({ providers: [] }),
    };
    render(<ChannelsSettings api={api as never} stepUp={jest.fn()} onUnauthorized={jest.fn()} />);
    await screen.findByLabelText('Fast tier');
    const providersSection = document.getElementById('model-providers') as HTMLElement;
    const decisions = document.getElementById('decisions') as HTMLElement;
    expect(decisions).toHaveAccessibleName('Decisions');
    expect(providersSection.contains(decisions)).toBe(false);
    expect(within(providersSection).queryByText(/TypeSafe|Decider/)).toBeNull();
    expect(within(providersSection).getByRole('heading')).toHaveTextContent('Model providers');
    await act(async () => undefined);
  });
});
