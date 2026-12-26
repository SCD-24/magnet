import {
  DecisionModels,
  DecisionProviders,
  ListModelsResponse,
  ModelRouting,
} from '@magnet/api-contract';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DecisionsSection } from './DecisionsSection';

const ROUTING = ModelRouting.parse({
  tiers: {
    fast: { provider: 'openai', model: 'gpt-mini', status: 'ok' },
    deep: { provider: 'anthropic', model: 'opus', status: 'provider_disconnected' },
  },
  decider: null,
  allow_stronger: false,
  version: 3,
});
const CATALOG = ListModelsResponse.parse({
  models: [
    { provider: 'openrouter', model: 'llama', display_name: 'Llama', default_for: [] },
    { provider: 'openai', model: 'gpt-mini', display_name: 'GPT Mini', default_for: [] },
  ],
});
const FAILED = 'Could not load your models.';

function makeApi(listModels: jest.Mock) {
  return {
    listModels,
    getModelRouting: jest.fn().mockResolvedValue(ROUTING),
    putModelRouting: jest.fn(),
    listDecisionProviders: jest.fn().mockResolvedValue(DecisionProviders.parse({ providers: [] })),
    listDecisionModels: jest.fn().mockResolvedValue(DecisionModels.parse({ models: [] })),
  };
}

const field = (name: string): HTMLElement => screen.getByRole('combobox', { name });

async function setup(listModels: jest.Mock): Promise<void> {
  render(<DecisionsSection api={makeApi(listModels) as never} onUnauthorized={jest.fn()} />);
  await screen.findByRole('combobox', { name: 'Fast tier provider' });
}

const never = (): jest.Mock => jest.fn().mockReturnValue(new Promise(() => undefined));

async function setupState(state: string): Promise<void> {
  if (state === 'loading') {
    await setup(never());
    expect(screen.getByText('Loading models…')).toBeInTheDocument();
    return;
  }
  await setup(jest.fn().mockRejectedValue(new Error('down')));
  await screen.findByText(FAILED);
}

describe.each(['loading', 'failed'])('DecisionsSection with a %s catalogue', (state) => {
  it('shows a working tier unmarked and keeps the warning of a broken one', async () => {
    await setupState(state);
    expect(field('Fast tier provider')).toHaveValue('OpenAI');
    expect(field('Fast tier model')).toHaveValue('gpt-mini');
    expect(field('Fast tier model')).not.toHaveAccessibleDescription();
    expect(field('Deep tier provider')).toHaveValue('Anthropic (not connected)');
    expect(field('Deep tier provider')).toHaveAccessibleDescription(/Not connected/);
    expect(field('Deep tier model')).toHaveValue('opus');
  });

  it.each(['Fast tier provider', 'Fast tier model'])(
    'opens %s with no active row, so Enter keeps the saved tier',
    async (name) => {
      await setupState(state);
      const input = field(name);
      const before = (input as HTMLInputElement).value;
      fireEvent.focus(input);
      expect(input).not.toHaveAttribute('aria-activedescendant');
      expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
      expect(input).toHaveValue(before);
      expect(screen.getByRole('button', { name: 'Save decisions' })).toBeDisabled();
    },
  );

  it.each(['o', 'not set', ''])('keeps the saved tier on typed %j and Enter', async (text) => {
    await setupState(state);
    const input = field('Fast tier provider');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: text } });
    expect(input).not.toHaveAttribute('aria-activedescendant');
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
    fireEvent.blur(input);
    expect(input).toHaveValue('OpenAI');
    expect(field('Fast tier model')).toHaveValue('gpt-mini');
    expect(screen.getByRole('button', { name: 'Save decisions' })).toBeDisabled();
  });

  it('still clears a tier with a click on Not set', async () => {
    await setupState(state);
    fireEvent.focus(field('Fast tier provider'));
    fireEvent.click(screen.getByRole('option', { name: 'Not set' }));
    expect(field('Fast tier provider')).toHaveValue('Not set');
    expect(screen.getByRole('button', { name: 'Save decisions' })).toBeEnabled();
  });
});

describe('DecisionsSection when the catalogue arrives', () => {
  it('names the saved model after a successful Retry', async () => {
    const listModels = jest.fn().mockRejectedValueOnce(new Error('down'));
    listModels.mockResolvedValue(CATALOG);
    await setup(listModels);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(field('Fast tier model')).toHaveValue('GPT Mini'));
    expect(screen.queryByText(FAILED)).toBeNull();
  });

  it('keeps the saved tier when it arrives in an open field', async () => {
    let arrive: (value: unknown) => void = () => undefined;
    await setup(jest.fn().mockReturnValue(new Promise((resolve) => (arrive = resolve))));
    fireEvent.focus(field('Fast tier provider'));
    await act(async () => arrive(CATALOG));
    fireEvent.keyDown(field('Fast tier provider'), { key: 'Enter' });
    expect(field('Fast tier provider')).toHaveValue('OpenAI');
    expect(field('Fast tier model')).toHaveValue('GPT Mini');
    expect(screen.getByRole('button', { name: 'Save decisions' })).toBeDisabled();
  });
});
